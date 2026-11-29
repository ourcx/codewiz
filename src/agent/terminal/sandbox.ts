import { existsSync, realpathSync } from 'node:fs';
import * as path from 'node:path';

export interface TerminalSandboxPolicy {
	// false 是用户显式关闭隔离后的兼容模式；不能因为后端缺失而自动改成 false。
	enabled: boolean;
	requireIsolation?: boolean;
	// Agent 进程唯一允许持久写入的业务目录。
	workspaceRoot: string;
	// 网络采用任务级全开/全关策略。域名白名单需要代理层支持，不能靠 Seatbelt 路径规则实现。
	networkAccess: 'allow' | 'deny';
	// CLI 通常需要生成 socket、lock、报告等临时文件，因此单独开放一个临时目录。
	tempRoot?: string;
}

export interface SandboxedLaunch {
	executable: string;
	args: string[];
	backend: 'none' | 'seatbelt' | 'bubblewrap';
	// 平台没有等价 OS 后端时仅降级隔离，不把“已沙箱”伪装成真实安全边界。
	warning?: string;
}

/**
 * 构建沙箱启动配置。
 * @param shell 要启动的命令
 * @param args 命令参数
 * @param policy 沙箱策略
 * @param {*} platform 平台类型
 * @returns 沙箱启动配置
 */
export function buildSandboxedLaunch(
	shell: string,
	args: string[],
	policy: TerminalSandboxPolicy,
	platform: NodeJS.Platform = process.platform,
): SandboxedLaunch {
	// 用户显式关闭沙箱时保留原始启动方式。这里是唯一允许返回裸进程的分支；
	// 后续任何“找不到 sandbox-exec/bwrap”的情况都必须抛错，避免安全配置静默失效。
	if (!policy.enabled) {
		return { executable: shell, args, backend: 'none' };
	}

	// macOS 的 /var 通常是 /private/var 的符号链接。Seatbelt 按规范化后的真实路径匹配，
	// 若 profile 里保留符号链接路径，表面位于白名单内的写入也可能被错误拒绝。
	const workspaceRoot = canonicalPath(policy.workspaceRoot);
	const tempRoot = canonicalPath(policy.tempRoot ?? defaultTempRoot(platform));

	if (platform === 'darwin') {
		// sandbox-exec 虽然已被 Apple 标记为 deprecated，但仍是 CLI 进程树可用的
		// Seatbelt 入口。规则会继承到 shell 启动的所有子进程，不能只约束第一层命令。
		const sandboxExec = '/usr/bin/sandbox-exec';
		if (!existsSync(sandboxExec)) {
			throw new Error('terminal sandbox is enabled, but macOS sandbox-exec is unavailable');
		}
		return {
			executable: sandboxExec,
			args: [
				'-p',
				buildSeatbeltProfile(workspaceRoot, tempRoot, policy.networkAccess),
				shell,
				...args,
			],
			backend: 'seatbelt',
		};
	}

	if (platform === 'linux') {
		// Bubblewrap 使用 mount/user/network namespace 隔离进程树。这里只接受系统级安装，
		// 不从项目 node_modules 或 PATH 任意位置加载同名程序，避免沙箱启动器被工作区投毒。
		const bubblewrap = ['/usr/bin/bwrap', '/bin/bwrap'].find(existsSync);
		if (!bubblewrap) {
			throw new Error('terminal sandbox is enabled, but Bubblewrap is unavailable');
		}
		const bubblewrapArgs = [
			// Agent 停止后连带终止沙箱，避免留下脱离会话的后台进程。
			'--die-with-parent',
			'--new-session',
			// 先把宿主根目录只读映射，保证编译器、运行时和系统库仍可读取。
			'--ro-bind',
			'/',
			'/',
			// 再把工作区覆盖成可写映射，命令只能在这里产生持久业务修改。
			'--bind',
			workspaceRoot,
			workspaceRoot,
		];
		const gitDirectory = path.join(workspaceRoot, '.git');
		if (existsSync(gitDirectory)) {
			// 工作区整体可写后，再把 .git 覆盖成只读。这样构建可以改源码和产物，
			// 但不能执行 commit/reset/clean 等会改变仓库元数据或绕过 checkpoint 的操作。
			bubblewrapArgs.push('--ro-bind', gitDirectory, gitDirectory);
		}
		// /proc 和 /dev 提供普通 CLI 运行所需的最小运行时视图；tempRoot 用于临时输出。
		bubblewrapArgs.push('--bind', tempRoot, tempRoot, '--proc', '/proc', '--dev', '/dev');
		if (policy.networkAccess === 'deny') {
			// 新网络 namespace 默认没有宿主网络接口，从边界上阻断外传和敏感 API 调用。
			bubblewrapArgs.push('--unshare-net');
		}
		bubblewrapArgs.push(shell, ...args);
		return {
			executable: bubblewrap,
			args: bubblewrapArgs,
			backend: 'bubblewrap',
		};
	}

	if (platform === 'win32' && !policy.requireIsolation) {
		return {
			executable: shell,
			args,
			backend: 'none',
			warning:
				'Windows 当前没有可用的 OS 沙箱后端；已在不启用 OS 隔离的模式下执行，命令守卫仍生效。',
		};
	}

	throw new Error(`terminal sandbox is enabled, but ${platform} has no configured sandbox backend`);
}

export function buildSeatbeltProfile(
	workspaceRoot: string,
	tempRoot: string,
	networkAccess: 'allow' | 'deny',
): string {
	const canonicalWorkspace = canonicalPath(workspaceRoot);
	const workspace = quoteSeatbeltPath(canonicalWorkspace);
	const gitDirectory = quoteSeatbeltPath(path.join(canonicalWorkspace, '.git'));
	const temporaryDirectory = quoteSeatbeltPath(canonicalPath(tempRoot));
	const rules = [
		'(version 1)',
		// 保留系统读取、动态库加载和普通进程能力，降低编译工具兼容性成本。
		// 文件写入和网络在下面用更具体的 deny 规则收紧。
		'(allow default)',
		// Seatbelt 的 deny 优先于 allow，不能先写 `(deny file-write*)` 再补 allow。
		// 正确表达是：目标不属于工作区、临时目录或设备目录时才拒绝写入。
		`(deny file-write* (require-not (require-any (subpath "${workspace}") (subpath "${temporaryDirectory}") (subpath "/dev"))))`,
		// .git 位于允许写入的工作区内，因此必须再用更具体的规则单独封闭。
		`(deny file-write* (subpath "${gitDirectory}"))`,
	];
	if (networkAccess === 'deny') {
		// network* 同时覆盖客户端连接和监听 socket，避免通过本地服务间接操作宿主应用。
		rules.push('(deny network*)');
	}
	return rules.join('\n');
}

function quoteSeatbeltPath(value: string): string {
	// Profile 是 S-expression 文本，路径中的反斜杠和双引号必须转义，不能直接插值。
	return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

function defaultTempRoot(platform: NodeJS.Platform): string {
	if (platform === 'darwin') {
		return process.env.TMPDIR?.trim() || '/private/tmp';
	}
	return process.env.TMPDIR?.trim() || '/tmp';
}

function canonicalPath(value: string): string {
	const resolved = path.resolve(value);
	// 尚未创建的路径无法 realpath，此时保留绝对路径；已存在路径必须消除符号链接。
	return existsSync(resolved) ? realpathSync(resolved) : resolved;
}
