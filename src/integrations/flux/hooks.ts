import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import { existsSync } from 'node:fs';
// 这个是灵动岛的 hook 文件，支持 1.0.25版本都的灵动岛提示 但是需要提前配置

export type FluxHookEventName =
	'SessionStart' | 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'Stop' | 'SessionEnd';

export type FluxHookPayload = {
	hook_event_name: FluxHookEventName;
	session_id: string;
	cwd?: string;
	prompt?: string;
	tool_name?: string;
	tool_input?: Record<string, unknown>;
	tool_result?: unknown;
	last_assistant_message?: string;
};

type HookProcess = {
	stdin: NodeJS.WritableStream;
	on: (event: string, listener: (...args: unknown[]) => void) => HookProcess;
};

/**
 * 将 CodeWiz 的 Agent 生命周期适配成 Flux Custom Agent Hook。
 *
 * Hook 全部采用 fire-and-forget：Flux 未安装、进程启动失败或单次写入失败时，
 * 不应阻塞或改变 CodeWiz 自身的聊天和工具执行流程。
 */
export class FluxHookReporter {
	private readonly sessionId = crypto.randomUUID();
	private sessionStarted = false;
	private sessionEnded = false;

	public constructor(
		private readonly getCwd: () => string | undefined,
		private readonly executable = process.env.CODEWIZ_FLUX_HOOKS_BIN,
		private readonly logger: (message: string) => void = () => {},
		private readonly source = process.env.CODEWIZ_FLUX_SOURCE_ID ?? 'custom:my-agent-codewiz',
	) {}

	public startSession() {
		if (this.sessionStarted || this.sessionEnded) {
			return;
		}
		this.sessionStarted = true;
		this.emit({
			hook_event_name: 'SessionStart',
			session_id: this.sessionId,
		});
	}

	public prompt(prompt: string) {
		this.emit({
			hook_event_name: 'UserPromptSubmit',
			session_id: this.sessionId,
			prompt: truncate(prompt),
		});
	}

	public toolStart(toolName: string, input: Record<string, unknown>) {
		this.emit({
			hook_event_name: 'PreToolUse',
			session_id: this.sessionId,
			tool_name: toolName,
			tool_input: truncateRecord(input),
		});
	}

	public toolResult(toolName: string, result: unknown) {
		this.emit({
			hook_event_name: 'PostToolUse',
			session_id: this.sessionId,
			tool_name: toolName,
			tool_result: truncateValue(result),
		});
	}

	public stop(lastAssistantMessage?: string) {
		if (!this.sessionStarted || this.sessionEnded) {
			return;
		}
		this.emit({
			hook_event_name: 'Stop',
			session_id: this.sessionId,
			last_assistant_message: lastAssistantMessage ? truncate(lastAssistantMessage) : undefined,
		});
	}

	public endSession() {
		if (!this.sessionStarted || this.sessionEnded) {
			return;
		}
		this.sessionEnded = true;
		this.emit({
			hook_event_name: 'SessionEnd',
			session_id: this.sessionId,
		});
	}

	private emit(payload: Omit<FluxHookPayload, 'cwd'> & { cwd?: string }) {
		const message: FluxHookPayload = {
			...payload,
			cwd: this.getCwd(),
		};

		const command = this.executable
			? {
					file: this.executable,
					args: ['--source', this.source],
					env: process.env,
				}
			: getDefaultHookCommand();

		if (!command) {
			this.logger('[disabled] Flux Desktop hook executable was not found');
			return;
		}

		this.logger(
			`send ${message.hook_event_name} source=${this.source} session=${message.session_id} command=${command.file}`,
		);

		let child: HookProcess;
		try {
			child = spawn(command.file, command.args, {
				stdio: ['pipe', 'ignore', 'ignore'],
				env: command.env,
			}) as unknown as HookProcess;
		} catch (error) {
			this.logger(`[spawn-error] ${formatError(error)}`);
			return;
		}

		child.on('error', (error) => {
			this.logger(`[process-error] ${message.hook_event_name}: ${formatError(error)}`);
		});
		child.on('close', (code, signal) => {
			this.logger(
				`complete ${message.hook_event_name} code=${String(code)} signal=${String(signal)}`,
			);
		});

		try {
			child.stdin.write(`${JSON.stringify(message)}\n`);
			child.stdin.end();
		} catch (error) {
			this.logger(`[write-error] ${message.hook_event_name}: ${formatError(error)}`);
		}
	}
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 获取默认的 Flux Custom Agent Hook 命令。
 * @returns
 */
function getDefaultHookCommand(): {
	file: string;
	args: string[];
	env: NodeJS.ProcessEnv;
} | null {
	const fluxApp = '/Applications/Flux Island.app/Contents/MacOS/Flux Island';
	const hookBinary = '/Applications/Flux Island.app/Contents/Resources/bin/flux-hooks';

	if (existsSync(fluxApp) && existsSync(hookBinary)) {
		return {
			file: fluxApp,
			args: [
				hookBinary,
				'--source',
				process.env.CODEWIZ_FLUX_SOURCE_ID ?? 'custom:my-agent-codewiz',
			],
			env: {
				...process.env,
				ELECTRON_RUN_AS_NODE: '1',
			},
		};
	}

	if (process.env.PATH) {
		return {
			file: 'flux-hooks',
			args: ['--source', process.env.CODEWIZ_FLUX_SOURCE_ID ?? 'custom:my-agent-codewiz'],
			env: process.env,
		};
	}

	return null;
}

/**
 * Flux Custom Agent Hook 最大字符数。
 */
const MAX_HOOK_VALUE_CHARS = 4_000;

/**
 * 截断字符串，确保不超过最大字符数。
 * @param value 要截断的字符串。
 * @returns
 */
function truncate(value: string): string {
	return value.length > MAX_HOOK_VALUE_CHARS
		? `${value.slice(0, MAX_HOOK_VALUE_CHARS)}\n[truncated]`
		: value;
}

/**
 * 截断记录，确保不超过最大字符数。
 * @param value 要截断的记录。
 * @returns
 */
function truncateRecord(value: Record<string, unknown>): Record<string, unknown> {
	let serialized: string;
	try {
		serialized = JSON.stringify(value);
	} catch {
		return { truncated: true, preview: '[unserializable]' };
	}

	return serialized.length <= MAX_HOOK_VALUE_CHARS
		? value
		: {
				truncated: true,
				preview: `${serialized.slice(0, MAX_HOOK_VALUE_CHARS)}\n[truncated]`,
			};
}

/**
 * 截断值，确保不超过最大字符数。
 * @param value 要截断的值。
 * @returns
 */
function truncateValue(value: unknown): unknown {
	let serialized: string;
	try {
		serialized = JSON.stringify(value);
	} catch {
		return '[unserializable]';
	}

	if (serialized.length <= MAX_HOOK_VALUE_CHARS) {
		return value;
	}

	return `${serialized.slice(0, MAX_HOOK_VALUE_CHARS)}\n[truncated]`;
}
