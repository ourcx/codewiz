import * as path from 'path';

// 终端工具是高风险能力：模型只负责“提出命令”，是否允许执行必须由本地规则决定。
// 这里采用偏保守策略：
// - 只允许常见研发命令作为入口；
// - 命中明显危险模式时直接拒绝；
// - 对有写入、发布或全局安装倾向的命令要求额外人工确认。
const ALLOW = [
	/^pnpm(\s|$)/,
	/^npm(\s|$)/,
	/^yarn(\s|$)/,
	/^git(\s|$)/,
	/^node(\s|$)/,
	/^npx(\s|$)/,
	/^tsc(\s|$)/,
	/^ls(\s|$)/,
	/^pwd(\s|$)/,
	/^cat(\s|$)/,
];

const DENY = [
	/\brm\s+-rf\s+\//,
	/:\(\)\s*\{/,
	/\bcurl\b.*\|\s*sh/,
	/\bwget\b.*\|\s*sh/,
	/\bsudo\b/,
	/>\s*\/dev\//,
	/\bgit\s+push\s+--force\b/,
];

const NEED_APPROVAL = [/\brm\b/, /\bgit\s+push\b/, /\bnpm\s+publish\b/, /--global\b/, /\s-g(\s|$)/];

export interface Verdict {
	blocked: boolean;
	needApproval: boolean;
	reason?: string;
}

export function checkCommand(command: string, cwd: string, workspaceRoot: string): Verdict {
	const cmd = command.trim();
	const resolvedRoot = path.resolve(workspaceRoot);
	const baseCwd = path.resolve(workspaceRoot, cwd);
	const normalized = normalizeCommandContext(cmd, baseCwd);
	const relativeCwd = path.relative(resolvedRoot, normalized.cwd);

	if (!normalized.command) {
		return { blocked: true, needApproval: false, reason: 'empty command' };
	}

	// 1. workspace 沙箱：禁止 cwd 逃出当前工作区。
	// path.relative 比 startsWith 更可靠，能避免 /repo 和 /repo2 这类前缀误判。
	if (relativeCwd.startsWith('..') || path.isAbsolute(relativeCwd)) {
		return { blocked: true, needApproval: false, reason: 'cwd escapes workspace' };
	}

	// 2. 黑名单 / 危险模式：命中后不再走审批，直接拒绝。
	if (DENY.some((re) => re.test(normalized.command))) {
		return { blocked: true, needApproval: false, reason: 'hit denylist' };
	}

	// 3. 白名单：非白名单命令默认拦截，后续如果要扩能力再显式加入。
	if (!ALLOW.some((re) => re.test(normalized.command))) {
		return { blocked: true, needApproval: false, reason: 'not in allowlist' };
	}

	// 4. 需人工审批命令：这些命令不一定危险，但可能改远端、删文件或污染全局环境。
	if (NEED_APPROVAL.some((re) => re.test(normalized.command))) {
		return { blocked: false, needApproval: true };
	}

	return { blocked: false, needApproval: false };
}

function normalizeCommandContext(
	command: string,
	baseCwd: string,
): { command: string; cwd: string } {
	// 允许一种受控的“先切目录再执行”形式：
	// `cd codewiz && git status`
	// 这样模型即使没学会用 cwd 参数，也能进入工作区内的子仓库。
	// 这里只接受单个 cd + && + 一条后续命令，避免把它变成绕过守卫的通道。
	const cdPrefixMatch = command.match(/^cd\s+(.+?)\s*&&\s*(.+)$/);
	if (!cdPrefixMatch) {
		return { command, cwd: baseCwd };
	}

	const [, rawTarget, nextCommand] = cdPrefixMatch;
	const target = rawTarget.trim();
	// 拒绝带变量展开、重定向和额外控制符的 cd 目标，只允许普通路径。
	if (!target || /[$`;&|><]/.test(target)) {
		return { command, cwd: baseCwd };
	}

	const nextCwd = path.resolve(baseCwd, target);
	return {
		command: nextCommand.trim(),
		cwd: nextCwd,
	};
}
