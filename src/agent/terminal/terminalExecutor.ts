import { createRequire } from 'node:module';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import type * as nodePty from 'node-pty';
import { buildSandboxedLaunch, type TerminalSandboxPolicy } from './sandbox.js';

export interface RunOpts {
	cwd: string;
	timeoutMs: number;
	maxBytes: number;
	maxLines: number;
	sandbox?: TerminalSandboxPolicy;
	signal?: AbortSignal;
	onChunk: (data: string) => void;
}

export interface RunResult {
	stdout: string;
	exitCode: number;
	timedOut: boolean;
	truncated: boolean;
	sandboxBackend?: 'none' | 'seatbelt' | 'bubblewrap';
	sandboxWarning?: string;
}

const ANSI = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;
const stripAnsi = (s: string) => s.replace(ANSI, '');

/**
 * 限制字符串的行数
 * @param chunk 要限制的字符串
 * @param currentLines 当前已打印的行数
 * @param maxLines 当前最大行数
 * @returns 限制后的字符串，以及是否超过 maxLines 行
 */
function limitChunkLines(
	chunk: string,
	currentLines: number,
	maxLines: number,
): { chunk: string; lines: number; truncated: boolean } {
	const remainingLines = maxLines - currentLines;
	if (remainingLines <= 0) {
		return { chunk: '', lines: currentLines, truncated: true };
	}

	let newlineCount = 0;
	let index = 0;
	while (newlineCount < remainingLines) {
		const next = chunk.indexOf('\n', index);
		if (next < 0) {
			return { chunk, lines: currentLines + newlineCount, truncated: false };
		}
		index = next + 1;
		newlineCount += 1;
	}

	return {
		chunk: chunk.slice(0, index),
		lines: currentLines + newlineCount,
		truncated: index < chunk.length,
	};
}

type PtyModule = typeof nodePty;

let cachedPtyModulePromise: Promise<PtyModule> | undefined;
const runtimeRequire = createRequire(__filename);
const DEFAULT_PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

// node-pty 是原生模块，不能在扩展激活阶段静态 import。
// 否则一旦 prebuild 未被正确打包或被错误 bundle 到 dist/extension.js 里，
// 扩展宿主就会去错误的相对路径查找 pty.node。
// 这里显式通过 createRequire(__filename) 从运行目录的 node_modules/node-pty 加载，
// 让 node-pty 自己基于其包目录解析 prebuilds。
async function loadPty(): Promise<PtyModule> {
	if (cachedPtyModulePromise) {
		return cachedPtyModulePromise;
	}

	cachedPtyModulePromise = Promise.resolve(runtimeRequire('node-pty') as PtyModule);
	return cachedPtyModulePromise;
}

export async function run(command: string, opts: RunOpts): Promise<RunResult> {
	const pty = await loadPty();
	const spawnEnv = buildSpawnEnv();
	const { shell, args } = resolveShell(command);
	// 沙箱通过“改写最终 executable + argv”实现，而不是在 Shell 文本前拼字符串：
	// 这样命令内容不会参与 wrapper 参数解析，也能保证 PTY 和 child_process fallback
	// 使用完全相同的 Seatbelt/Bubblewrap 策略。
	const launch = opts.sandbox
		? buildSandboxedLaunch(shell, args, opts.sandbox)
		: { executable: shell, args, backend: 'none' as const };

	try {
		const result = await runWithPty(pty, launch.executable, launch.args, opts, spawnEnv);
		return { ...result, sandboxBackend: launch.backend, sandboxWarning: launch.warning };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);

		// node-pty 在某些宿主环境中即使 native 已成功加载，仍可能在真正 spawn shell 时失败。
		// 这里自动回退到 child_process：
		// - 保住 terminal_execute 的可用性；
		// - 同时不放弃 liveOutput 的流式体验。
		// 只要 fallback 成功，用户无需感知底层是否用了 PTY。这里回退的只是进程 IO 实现，
		// executable/args 仍使用上面已经生成的沙箱 wrapper，不能回退成裸 shell。
		if (!message.includes('posix_spawnp failed')) {
			throw new Error(
				`failed to spawn terminal shell "${launch.executable}" in "${opts.cwd}": ${message}`,
			);
		}

		const result = await runWithChildProcess(launch.executable, launch.args, opts, spawnEnv);
		return { ...result, sandboxBackend: launch.backend, sandboxWarning: launch.warning };
	}
}

/**
 * 使用 PTY 执行命令。
 * @param pty PTY 模块
 * @param shell 要启动的命令
 * @param args 命令参数
 * @param opts 执行选项
 * @param spawnEnv 环境变量
 * @returns 执行结果
 */
async function runWithPty(
	pty: PtyModule,
	shell: string,
	args: string[],
	opts: RunOpts,
	spawnEnv: Record<string, string>,
): Promise<RunResult> {
	return new Promise((resolve, reject) => {
		// 优先使用 pty：
		// - CLI 更可能输出彩色/增量内容；
		// - 某些依赖 tty 的命令体验更接近真实终端。
		let proc: ReturnType<PtyModule['spawn']>;
		try {
			proc = pty.spawn(shell, args, {
				cwd: opts.cwd,
				env: spawnEnv,
				cols: 120,
				rows: 30,
			});
		} catch (error) {
			reject(error instanceof Error ? error : new Error(String(error)));
			return;
		}

		let buf = '';
		let bytes = 0;
		let timedOut = false;
		let settled = false;
		let truncated = false;
		let resultLines = 0;

		const finish = (result: RunResult) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			opts.signal?.removeEventListener('abort', onAbort);
			resolve(result);
		};

		const fail = (error: Error) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			opts.signal?.removeEventListener('abort', onAbort);
			reject(error);
		};

		const killProcess = () => {
			try {
				proc.kill();
			} catch {
				// 某些平台上进程已经退出时 kill 会抛错；这里静默吞掉即可。
			}
		};

		const onAbort = () => {
			killProcess();
			fail(new Error('terminal execution aborted'));
		};

		if (opts.signal?.aborted) {
			onAbort();
			return;
		}

		opts.signal?.addEventListener('abort', onAbort, { once: true });

		const timer = setTimeout(() => {
			timedOut = true;
			killProcess();
		}, opts.timeoutMs);

		let outputLines = 0;
		let outputLimitReached = false;
		const emitChunk = (chunk: string) => {
			if (outputLimitReached) return;
			const remainingLines = opts.maxLines - outputLines;
			if (remainingLines <= 0) {
				outputLimitReached = true;
				return;
			}
			const newlineCount = (chunk.match(/\n/g) ?? []).length;
			if (newlineCount <= remainingLines) {
				opts.onChunk(chunk);
				outputLines += newlineCount;
				return;
			}
			let emitted = 0;
			let index = 0;
			while (emitted < remainingLines) {
				const next = chunk.indexOf('\n', index);
				if (next < 0) break;
				index = next + 1;
				emitted += 1;
			}
			opts.onChunk(chunk.slice(0, index));
			outputLines += emitted;
			outputLimitReached = true;
		};

		proc.onData((chunk) => {
			emitChunk(chunk);

			// 面板侧看全量输出；回给 LLM 的聚合结果则必须限长，避免超长 stdout 打爆上下文。
			if (bytes >= opts.maxBytes) {
				truncated = true;
				return;
			}

			const limited = limitChunkLines(chunk, resultLines, opts.maxLines);
			resultLines = limited.lines;
			if (limited.truncated) {
				truncated = true;
			}
			const remaining = opts.maxBytes - bytes;
			if (limited.chunk.length > remaining) {
				buf += limited.chunk.slice(0, remaining);
				bytes = opts.maxBytes;
				truncated = true;
				return;
			}

			buf += limited.chunk;
			bytes += limited.chunk.length;
		});

		proc.onExit(({ exitCode }) => {
			finish({
				stdout: stripAnsi(buf),
				exitCode: exitCode ?? -1,
				timedOut,
				truncated,
			});
		});
	});
}

async function runWithChildProcess(
	shell: string,
	args: string[],
	opts: RunOpts,
	spawnEnv: Record<string, string>,
): Promise<RunResult> {
	return new Promise((resolve, reject) => {
		let proc: ChildProcessWithoutNullStreams;
		try {
			proc = spawn(shell, args, {
				cwd: opts.cwd,
				env: spawnEnv,
				stdio: 'pipe',
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			reject(new Error(`failed to spawn fallback shell "${shell}" in "${opts.cwd}": ${message}`));
			return;
		}

		let buf = '';
		let bytes = 0;
		let timedOut = false;
		let settled = false;
		let truncated = false;
		let outputLines = 0;
		let outputLimitReached = false;
		let resultLines = 0;

		const appendChunk = (chunk: string) => {
			// 实时输出与返回给模型的内容使用同一行数上限。
			if (!outputLimitReached) {
				const remainingLines = opts.maxLines - outputLines;
				if (remainingLines <= 0) {
					outputLimitReached = true;
				} else {
					const newlineCount = (chunk.match(/\n/g) ?? []).length;
					if (newlineCount <= remainingLines) {
						opts.onChunk(chunk);
						outputLines += newlineCount;
					} else {
						let emitted = 0;
						let index = 0;
						while (emitted < remainingLines) {
							const next = chunk.indexOf('\n', index);
							if (next < 0) break;
							index = next + 1;
							emitted += 1;
						}
						opts.onChunk(chunk.slice(0, index));
						outputLines += emitted;
						outputLimitReached = true;
					}
				}
			}
			if (bytes >= opts.maxBytes) {
				truncated = true;
				return;
			}
			const limited = limitChunkLines(chunk, resultLines, opts.maxLines);
			resultLines = limited.lines;
			if (limited.truncated) {
				truncated = true;
			}
			const remaining = opts.maxBytes - bytes;
			if (limited.chunk.length > remaining) {
				buf += limited.chunk.slice(0, remaining);
				bytes = opts.maxBytes;
				truncated = true;
				return;
			}
			buf += limited.chunk;
			bytes += limited.chunk.length;
		};

		const finish = (result: RunResult) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			opts.signal?.removeEventListener('abort', onAbort);
			resolve(result);
		};

		const fail = (error: Error) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			opts.signal?.removeEventListener('abort', onAbort);
			reject(error);
		};

		const killProcess = () => {
			try {
				proc.kill();
			} catch {
				// child_process 已退出时 kill 报错可忽略。
			}
		};

		const onAbort = () => {
			killProcess();
			fail(new Error('terminal execution aborted'));
		};

		if (opts.signal?.aborted) {
			onAbort();
			return;
		}

		opts.signal?.addEventListener('abort', onAbort, { once: true });

		const timer = setTimeout(() => {
			timedOut = true;
			killProcess();
		}, opts.timeoutMs);

		proc.stdout.on('data', (chunk: Buffer | string) => {
			appendChunk(chunk.toString());
		});
		proc.stderr.on('data', (chunk: Buffer | string) => {
			appendChunk(chunk.toString());
		});

		proc.once('error', (error) => {
			fail(error);
		});

		proc.once('close', (exitCode) => {
			finish({
				stdout: stripAnsi(buf),
				exitCode: exitCode ?? -1,
				timedOut,
				truncated,
			});
		});
	});
}

function resolveShell(command: string): { shell: string; args: string[] } {
	if (process.platform === 'win32') {
		return {
			shell: 'powershell.exe',
			args: ['-Command', command],
		};
	}

	// VS Code 扩展宿主里的 SHELL 未必存在，尤其在被其他启动器包裹时。
	// 这里优先选真实存在的绝对路径，避免 node-pty 因找不到 shell 直接抛 posix_spawnp failed。
	const candidates = [process.env.SHELL, '/bin/zsh', '/bin/bash', '/bin/sh'].filter(
		(value): value is string => Boolean(value),
	);
	const shell = candidates.find((candidate) => candidate.startsWith('/') && existsSync(candidate));

	return {
		shell: shell ?? '/bin/sh',
		args: ['-lc', command],
	};
}

function buildSpawnEnv(): Record<string, string> {
	const env = process.env;
	const nextEnv: Record<string, string> = {
		PATH: env.PATH?.trim() ? env.PATH : DEFAULT_PATH,
		TERM: env.TERM?.trim() ? env.TERM : 'xterm-256color',
		LANG: env.LANG?.trim() ? env.LANG : 'en_US.UTF-8',
		GIT_OPTIONAL_LOCKS: '0',
	};

	// 这些变量会影响 shell 启动和 git 行为，但值通常较短、较稳定，适合保留。
	for (const key of ['HOME', 'USER', 'LOGNAME', 'TMPDIR']) {
		const value = env[key];
		if (typeof value === 'string' && value.trim()) {
			nextEnv[key] = value;
		}
	}

	// SHELL 只在它是一个真实存在的绝对路径时才保留，避免把脏值继续带给子进程。
	if (typeof env.SHELL === 'string' && env.SHELL.startsWith('/') && existsSync(env.SHELL)) {
		nextEnv.SHELL = env.SHELL;
	}

	return nextEnv;
}
