import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { LLMMessage } from '../../chat/index.js';
import type { AgentModelOption } from '../../shared/agent-routing.js';
import type { RunAgentOptions, RunAgentResult } from '../loop.js';
import {
	isReadOnlyTask,
	type TaskExecutor,
	type TaskExecutorCallbacks,
	type TaskRecord,
} from '../tasks/types.js';

const execFileAsync = promisify(execFile);

export function piAgentBinary(): string {
	if (process.env.CODEWIZ_PI_PATH?.trim()) {
		return process.env.CODEWIZ_PI_PATH.trim();
	}
	const candidates = [
		join(homedir(), '.local', 'bin', 'pi'),
		'/opt/homebrew/bin/pi',
		'/usr/local/bin/pi',
	];
	for (const candidate of candidates) {
		if (existsSync(candidate)) {
			return candidate;
		}
	}
	return 'pi';
}

function extractText(content: unknown): string {
	if (typeof content === 'string') {
		return content;
	}
	if (!Array.isArray(content)) {
		return '';
	}
	return content
		.map((part) => {
			if (typeof part === 'string') return part;
			if (!part || typeof part !== 'object') return '';
			const record = part as Record<string, unknown>;
			if (record.type === 'text' && typeof record.text === 'string') return record.text;
			return '';
		})
		.join('');
}

function renderPiConversationPrompt(messages: LLMMessage[]): string {
	return messages
		.map((msg) => {
			const text =
				typeof msg.content === 'string'
					? msg.content
					: msg.content
							.map((part) => (part.type === 'text' ? part.text : `[${part.type}]`))
							.join('\n');
			return `[${msg.role}]\n${text}`;
		})
		.join('\n\n');
}

export async function loadPiModels(binary = piAgentBinary()): Promise<AgentModelOption[]> {
	try {
		const { stdout } = await execFileAsync(binary, ['--list-models'], { timeout: 5_000 });
		const models: AgentModelOption[] = [];
		const seen = new Set<string>();
		for (const rawLine of stdout.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line || line.startsWith('#') || /^provider\b/i.test(line) || /^[-=]+$/.test(line)) {
				continue;
			}
			const columns = line.split(/\s+/);
			const candidate =
				columns.length >= 2 && columns[0].includes('/') ? columns[0] : (columns[1] ?? columns[0]);
			if (!candidate || seen.has(candidate)) continue;
			seen.add(candidate);
			models.push({ value: candidate, label: candidate });
		}
		return models.slice(0, 200);
	} catch {
		return [];
	}
}

export async function runPiConversation(
	options: RunAgentOptions,
	cwd: string,
	allowWrite: boolean,
	binary = piAgentBinary(),
): Promise<RunAgentResult> {
	const prompt = renderPiConversationPrompt(options.messages);
	const args = ['--mode', 'json', '--no-session'];
	if (!allowWrite) {
		args.push('--tools', 'read,grep,find,ls');
	}
	if (options.model?.trim()) {
		args.push('--model', options.model.trim());
	}
	args.push('-p', prompt);

	const env = { ...process.env };
	delete env.CODEWIZ_TASK_TOKEN;

	return new Promise<RunAgentResult>((resolve, reject) => {
		const child = spawn(binary, args, {
			cwd,
			env,
			detached: process.platform !== 'win32',
		});
		let stderr = '';
		let finalText = '';
		let settled = false;

		const stop = () => {
			if (process.platform === 'win32' || !child.pid) {
				child.kill();
				return;
			}
			try {
				process.kill(-child.pid, 'SIGTERM');
			} catch {
				// 忽略已退出进程
			}
		};

		const onAbort = () => {
			stop();
			if (!settled) {
				settled = true;
				reject(new Error('Pi 对话已取消。'));
			}
		};
		if (options.signal) {
			if (options.signal.aborted) {
				onAbort();
				return;
			}
			options.signal.addEventListener('abort', onAbort, { once: true });
		}

		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk: string) => {
			stderr = (stderr + chunk).slice(-2_000);
		});
		child.on('error', (error) => {
			if (!settled) {
				settled = true;
				reject(new Error(`启动 Pi CLI 失败：${error.message}`));
			}
		});
		child.stdin.end();

		createInterface({ input: child.stdout }).on('line', (line: string) => {
			try {
				const event = JSON.parse(line) as Record<string, unknown>;
				const delta = extractPiTextDelta(event);
				if (delta) {
					finalText += delta;
					options.onTextDelta?.(delta);
				}
				const completed = extractPiFinalMessage(event);
				if (completed && !finalText) {
					finalText = completed;
					options.onTextDelta?.(completed);
				}
			} catch {
				// 忽略非 JSON 日志行
			}
		});

		child.once('close', (code) => {
			options.signal?.removeEventListener('abort', onAbort);
			if (settled) return;
			settled = true;
			if (code !== 0 && !finalText.trim()) {
				reject(new Error(stderr.trim() || `Pi CLI 退出码 ${code}。`));
				return;
			}
			const answer = finalText.trim();
			resolve({
				lastAssistantText: answer,
				steps: 1,
				messages: [...options.messages, { role: 'assistant', content: answer }],
			});
		});
	});
}

function extractPiTextDelta(event: Record<string, unknown>): string {
	if (event.type === 'text_delta' && typeof event.delta === 'string') {
		return event.delta;
	}
	if (event.type === 'message_update') {
		const assistantEvent = event.assistantMessageEvent as Record<string, unknown> | undefined;
		if (assistantEvent?.type === 'text_delta' && typeof assistantEvent.delta === 'string') {
			return assistantEvent.delta;
		}
	}
	return '';
}

function extractPiFinalMessage(event: Record<string, unknown>): string {
	if (event.type === 'message_end' || event.type === 'turn_end') {
		const message = event.message as Record<string, unknown> | undefined;
		if (message?.role === 'assistant') {
			return extractText(message.content);
		}
	}
	if (event.type === 'agent_end' && Array.isArray(event.messages)) {
		for (let idx = event.messages.length - 1; idx >= 0; idx--) {
			const msg = event.messages[idx] as Record<string, unknown> | undefined;
			if (msg?.role === 'assistant') {
				const text = extractText(msg.content);
				if (text.trim()) return text;
			}
		}
	}
	return '';
}

export class PiTaskExecutor implements TaskExecutor {
	public readonly id = 'pi' as const;
	private readonly active = new Map<
		string,
		{ child: ChildProcessWithoutNullStreams; cancelled: boolean }
	>();

	public constructor(private readonly binary = piAgentBinary()) {}

	public async checkAvailability() {
		try {
			const { stdout } = await execFileAsync(this.binary, ['--version'], { timeout: 5_000 });
			return { available: true, version: stdout.trim() };
		} catch {
			return {
				available: false,
				reason:
					'未找到可用的 pi，请先安装 @earendil-works/pi-coding-agent 或配置 CODEWIZ_PI_PATH。',
			};
		}
	}

	public async startTask(task: TaskRecord, prompt: string, callbacks: TaskExecutorCallbacks) {
		const cwd = task.executionWorkspaceRoot ?? task.workspaceRoot;
		const args = ['--mode', 'json', '--no-session'];
		if (isReadOnlyTask(task)) {
			args.push('--tools', 'read,grep,find,ls');
		}
		if (task.model?.trim()) {
			args.push('--model', task.model.trim());
		}
		args.push('-p', prompt);

		const env = { ...process.env };
		delete env.CODEWIZ_TASK_TOKEN;

		const child = spawn(this.binary, args, {
			cwd,
			env,
			detached: process.platform !== 'win32',
		});
		const state = { child, cancelled: false };
		this.active.set(task.taskId, state);

		let stderr = '';
		let startupError: string | undefined;
		let timedOut = false;
		let streamedText = '';
		let finalMessage = '';
		const activeCommands = new Map<string, { command: string; cwd: string }>();

		const timer = setTimeout(() => {
			timedOut = true;
			this.stop(child);
		}, 600_000);

		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk: string) => {
			stderr = (stderr + chunk).slice(-2_000);
		});
		child.on('error', (error) => {
			startupError = error.message;
		});
		child.stdin.on('error', () => undefined);

		createInterface({ input: child.stdout }).on('line', (line: string) => {
			try {
				const event = JSON.parse(line) as Record<string, unknown>;
				if (
					(event.type === 'session' || event.type === 'session_start') &&
					typeof event.id === 'string'
				) {
					callbacks.onNativeIds?.({ threadId: event.id });
				}
				const delta = extractPiTextDelta(event);
				if (delta) {
					streamedText += delta;
					callbacks.onAgentMessageDelta?.(delta);
				}
				const completed = extractPiFinalMessage(event);
				if (completed.trim()) {
					finalMessage = completed.trim();
					callbacks.onAgentMessageComplete?.(finalMessage);
				}
				if (event.type === 'tool_execution_start') {
					const toolName = typeof event.toolName === 'string' ? event.toolName : '';
					const toolCallId =
						typeof event.toolCallId === 'string' ? event.toolCallId : `pi_${Date.now()}`;
					const toolArgs = (event.args as Record<string, unknown> | undefined) ?? {};
					if (toolName === 'bash' || toolName === 'shell') {
						const command = typeof toolArgs.command === 'string' ? toolArgs.command : '';
						if (command) {
							activeCommands.set(toolCallId, { command, cwd });
							callbacks.onCommandStarted?.({ id: toolCallId, command, cwd });
						}
					} else if (toolName === 'write' || toolName === 'edit' || toolName === 'patch') {
						const targetPath =
							typeof toolArgs.path === 'string'
								? toolArgs.path
								: typeof toolArgs.file_path === 'string'
									? toolArgs.file_path
									: undefined;
						if (targetPath) {
							callbacks.onFileTouched?.([targetPath]);
						}
					}
				}
				if (event.type === 'tool_execution_end') {
					const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : '';
					const cmd = activeCommands.get(toolCallId);
					if (cmd) {
						activeCommands.delete(toolCallId);
						const isError = event.isError === true;
						const result = event.result as Record<string, unknown> | undefined;
						const output =
							typeof result === 'string'
								? result
								: extractText(result?.content) ||
									(typeof result?.output === 'string' ? result.output : '');
						callbacks.onCommandCompleted?.({
							id: toolCallId,
							command: cmd.command,
							cwd: cmd.cwd,
							exitCode: isError ? 1 : 0,
							status: isError ? 'failed' : 'passed',
							output,
						});
					}
				}
			} catch {
				// 忽略 CLI 普通日志行
			}
		});

		child.once('close', (code) => {
			clearTimeout(timer);
			this.active.delete(task.taskId);
			const finalText = finalMessage || streamedText.trim();
			const completed = code === 0 && Boolean(finalText) && !timedOut;
			callbacks.onTurnCompleted?.({
				status: state.cancelled ? 'cancelled' : completed ? 'completed' : 'failed',
				finalText,
				error:
					state.cancelled || completed
						? undefined
						: (startupError ??
							(timedOut ? 'Pi 执行超时。' : stderr.trim() || `Pi 退出码 ${code}，未确认结果。`)),
			});
		});

		child.stdin.end();
		return {};
	}

	public async steerTask() {
		return {
			deliveryStatus: 'rejected' as const,
			reason: 'Pi 非交互任务当前不接受实时追加指令。',
		};
	}

	public async cancelTask(task: TaskRecord) {
		const state = this.active.get(task.taskId);
		if (!state) {
			throw new Error('找不到活跃 Pi 任务。');
		}
		state.cancelled = true;
		this.stop(state.child);
	}

	public async respondApproval() {
		throw new Error('Pi 任务不接受交互式审批。');
	}

	public dispose() {
		for (const { child } of this.active.values()) {
			this.stop(child);
		}
	}

	private stop(child: ChildProcessWithoutNullStreams) {
		if (process.platform === 'win32' || !child.pid) {
			child.kill();
			return;
		}
		try {
			process.kill(-child.pid, 'SIGTERM');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
				throw error;
			}
		}
	}
}
