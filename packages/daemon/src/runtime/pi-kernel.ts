import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type {
	RuntimeAvailability,
	RuntimeCapabilities,
	StartSessionOptions,
	WorkerRuntime,
	WorkerSessionHandle,
	WorkerTurnCallbacks,
	WorkerTurnResult,
} from './worker-runtime.js';

const execFileAsync = promisify(execFile);

/**
 * Strict LF-only (0x0A) JSONL frame parser per Pi RPC specification (`rpc.md`).
 * Deliberately avoids Node.js `readline`, which splits on Unicode U+2028/U+2029
 * line/paragraph separators that are valid inside JSON string literals.
 */
export class LfJsonlParser {
	private chunks: Buffer[] = [];

	public push(chunk: Buffer | string, onRecord: (record: Record<string, unknown>) => void): void {
		const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
		if (buf.length === 0) {
			return;
		}
		this.chunks.push(buf);
		const combined = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
		let offset = 0;

		while (offset < combined.length) {
			const lfIndex = combined.indexOf(0x0a, offset);
			if (lfIndex < 0) {
				break;
			}
			const end = lfIndex > offset && combined[lfIndex - 1] === 0x0d ? lfIndex - 1 : lfIndex;
			const line = combined.subarray(offset, end).toString('utf8');
			offset = lfIndex + 1;
			if (!line.trim()) {
				continue;
			}
			try {
				const parsed: unknown = JSON.parse(line);
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					onRecord(parsed as Record<string, unknown>);
				}
			} catch {
				// Ignore non-JSON diagnostic lines
			}
		}

		this.chunks = offset < combined.length ? [combined.subarray(offset)] : [];
	}

	public flush(onRecord: (record: Record<string, unknown>) => void): void {
		if (this.chunks.length === 0) {
			return;
		}
		const line = Buffer.concat(this.chunks).toString('utf8').replace(/\r$/, '');
		this.chunks = [];
		if (!line.trim()) {
			return;
		}
		try {
			const parsed: unknown = JSON.parse(line);
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				onRecord(parsed as Record<string, unknown>);
			}
		} catch {
			// Ignore trailing non-JSON text
		}
	}
}

export interface PiCredentialBridge {
	provider?: string;
	apiKey?: string;
	baseUrl?: string;
	model?: string;
	envVars?: Record<string, string>;
}

export interface PiRuntimeKernelOptions {
	binary?: string;
	extraArgs?: string[];
	sessionDir?: string;
	agentDir?: string;
	extensionPaths?: string[];
	credentialBridge?: () => Promise<PiCredentialBridge | undefined> | PiCredentialBridge | undefined;
	commandTimeoutMs?: number;
	turnTimeoutMs?: number;
}

interface PendingRpcCommand {
	resolve: (data: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface ActiveTurnState {
	callbacks?: WorkerTurnCallbacks;
	streamedText: string;
	finalText: string;
	aborted: boolean;
	resolve: (result: WorkerTurnResult) => void;
	timer: ReturnType<typeof setTimeout>;
}

export function resolvePiBinary(explicit?: string): string {
	if (explicit?.trim()) {
		return explicit.trim();
	}
	if (process.env.CODEWIZ_PI_PATH?.trim()) {
		return process.env.CODEWIZ_PI_PATH.trim();
	}
	const candidates = [
		path.join(homedir(), '.local', 'bin', 'pi'),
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

function extractTextContent(content: unknown): string {
	if (typeof content === 'string') {
		return content;
	}
	if (!Array.isArray(content)) {
		return '';
	}
	return content
		.map((part) => {
			if (typeof part === 'string') {
				return part;
			}
			if (part && typeof part === 'object') {
				const rec = part as Record<string, unknown>;
				if (rec.type === 'text' && typeof rec.text === 'string') {
					return rec.text;
				}
			}
			return '';
		})
		.join('');
}

export class PiRpcSession {
	private child?: ChildProcessWithoutNullStreams;
	private readonly parser = new LfJsonlParser();
	private readonly pending = new Map<string, PendingRpcCommand>();
	private nextReqId = 1;
	private activeTurn?: ActiveTurnState;
	private stderrTail = '';
	private closed = false;
	public sessionRef?: string;
	public currentModel?: string;

	public constructor(
		private readonly binary: string,
		private readonly args: string[],
		private readonly cwd: string,
		private readonly env: Record<string, string | undefined>,
		private readonly commandTimeoutMs: number,
		private readonly turnTimeoutMs: number,
	) {}

	public async start(): Promise<void> {
		if (this.child && !this.closed) {
			return;
		}
		const child = spawn(this.binary, this.args, {
			cwd: this.cwd,
			env: this.env,
			stdio: ['pipe', 'pipe', 'pipe'],
			windowsHide: true,
		});
		this.child = child;
		this.closed = false;

		child.stdout.on('data', (chunk: Buffer) => {
			this.parser.push(chunk, (record) => this.handleRecord(record));
		});
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk: string) => {
			this.stderrTail = (this.stderrTail + chunk).slice(-4_000);
		});
		child.once('error', (error) => {
			this.handleExit(`Pi RPC 启动失败：${error.message}`);
		});
		child.once('close', (code, signal) => {
			this.parser.flush((record) => this.handleRecord(record));
			const detail = this.stderrTail.trim();
			this.handleExit(
				`Pi RPC 进程退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${detail ? `: ${detail}` : ''}`,
			);
		});

		try {
			const state = (await this.sendCommand('get_state')) as Record<string, unknown> | undefined;
			if (typeof state?.sessionFile === 'string') {
				this.sessionRef = state.sessionFile;
			} else if (typeof state?.sessionId === 'string') {
				this.sessionRef = state.sessionId;
			}
		} catch (error) {
			await this.shutdown();
			throw error;
		}
	}

	public sendCommand(
		type: string,
		payload: Record<string, unknown> = {},
		timeoutMs = this.commandTimeoutMs,
	): Promise<unknown> {
		if (!this.child || this.closed || !this.child.stdin.writable) {
			return Promise.reject(new Error('Pi RPC 进程未连接。'));
		}
		const id = `req_${this.nextReqId++}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`Pi RPC 命令超时：${type}`));
			}, timeoutMs);

			this.pending.set(id, { resolve, reject, timer });
			const frame = `${JSON.stringify({ id, type, ...payload })}\n`;
			this.child!.stdin.write(frame, 'utf8');
		});
	}

	public async prompt(message: string, callbacks?: WorkerTurnCallbacks): Promise<WorkerTurnResult> {
		if (this.activeTurn) {
			throw new Error('Pi 会话已有进行中的轮次，请使用 steer 或 follow_up。');
		}
		return new Promise<WorkerTurnResult>((resolve, reject) => {
			const timer = setTimeout(() => {
				if (this.activeTurn) {
					const turn = this.activeTurn;
					this.activeTurn = undefined;
					void this.sendCommand('abort').catch(() => undefined);
					turn.resolve({
						status: 'failed',
						text: turn.finalText || turn.streamedText.trim(),
						error: 'Pi 执行轮次超时。',
						sessionRef: this.sessionRef,
					});
				}
			}, this.turnTimeoutMs);

			const turn: ActiveTurnState = {
				callbacks,
				streamedText: '',
				finalText: '',
				aborted: false,
				resolve,
				timer,
			};
			this.activeTurn = turn;

			this.sendCommand('prompt', { message })
				.then((data) => {
					const rec = data as Record<string, unknown> | undefined;
					// Per Pi rpc.md: disposition="handled" means an extension handled it without emitting agent_settled
					if (rec?.disposition === 'handled' && this.activeTurn === turn) {
						clearTimeout(turn.timer);
						this.activeTurn = undefined;
						resolve({
							status: 'completed',
							text: turn.finalText || turn.streamedText.trim(),
							sessionRef: this.sessionRef,
						});
					}
				})
				.catch((error: unknown) => {
					clearTimeout(turn.timer);
					if (this.activeTurn === turn) {
						this.activeTurn = undefined;
					}
					reject(error instanceof Error ? error : new Error(String(error)));
				});
		});
	}

	public async steer(message: string): Promise<{ accepted: boolean; reason?: string }> {
		try {
			await this.sendCommand('steer', { message });
			return { accepted: true };
		} catch (error) {
			return {
				accepted: false,
				reason: error instanceof Error ? error.message : String(error),
			};
		}
	}

	public async followUp(message: string): Promise<{ accepted: boolean; reason?: string }> {
		try {
			await this.sendCommand('follow_up', { message });
			return { accepted: true };
		} catch (error) {
			return {
				accepted: false,
				reason: error instanceof Error ? error.message : String(error),
			};
		}
	}

	public async setModel(modelSpec: string): Promise<void> {
		const slashIdx = modelSpec.indexOf('/');
		const payload =
			slashIdx > 0
				? { provider: modelSpec.slice(0, slashIdx), modelId: modelSpec.slice(slashIdx + 1) }
				: { modelId: modelSpec };
		await this.sendCommand('set_model', payload);
		this.currentModel = modelSpec;
	}

	public async abort(): Promise<void> {
		if (this.activeTurn) {
			this.activeTurn.aborted = true;
		}
		await this.sendCommand('abort').catch(() => undefined);
	}

	public async shutdown(): Promise<void> {
		if (this.closed) {
			return;
		}
		this.closed = true;
		const child = this.child;
		this.child = undefined;
		this.rejectAllPending(new Error('Pi RPC 会话已关闭。'));
		if (!child) {
			return;
		}
		try {
			child.stdin.end();
		} catch {
			// Ignore already closed stdin
		}
		await new Promise<void>((resolve) => {
			const killTimer = setTimeout(() => {
				try {
					child.kill('SIGTERM');
				} catch {
					// Ignore
				}
				resolve();
			}, 1_500);
			child.once('close', () => {
				clearTimeout(killTimer);
				resolve();
			});
		});
	}

	private handleRecord(record: Record<string, unknown>): void {
		if (record.type === 'response') {
			const id = typeof record.id === 'string' ? record.id : undefined;
			if (!id) {
				return;
			}
			const pending = this.pending.get(id);
			if (!pending) {
				return;
			}
			this.pending.delete(id);
			clearTimeout(pending.timer);
			if (record.success === false) {
				pending.reject(
					new Error(
						typeof record.error === 'string'
							? record.error
							: `Pi RPC 命令失败：${String(record.command ?? '')}`,
					),
				);
			} else {
				pending.resolve(record.data);
			}
			return;
		}

		// Session events
		if (
			(record.type === 'session' || record.type === 'session_start') &&
			typeof record.sessionFile === 'string'
		) {
			this.sessionRef = record.sessionFile;
			this.activeTurn?.callbacks?.onSessionRef?.(record.sessionFile);
		} else if (
			(record.type === 'session' || record.type === 'session_start') &&
			typeof record.id === 'string' &&
			!this.sessionRef
		) {
			this.sessionRef = record.id;
			this.activeTurn?.callbacks?.onSessionRef?.(record.id);
		}

		const turn = this.activeTurn;
		if (!turn) {
			return;
		}

		// Stream text deltas
		let delta = '';
		if (record.type === 'text_delta' && typeof record.delta === 'string') {
			delta = record.delta;
		} else if (record.type === 'message_update') {
			const assistantEvent = record.assistantMessageEvent as Record<string, unknown> | undefined;
			if (assistantEvent?.type === 'text_delta' && typeof assistantEvent.delta === 'string') {
				delta = assistantEvent.delta;
			}
		}
		if (delta) {
			turn.streamedText += delta;
			turn.callbacks?.onTextDelta?.(delta);
		}

		// Authoritative assistant message capture
		if (record.type === 'message_end' || record.type === 'turn_end') {
			const message = record.message as Record<string, unknown> | undefined;
			if (message?.role === 'assistant') {
				const text = extractTextContent(message.content).trim();
				if (text) {
					turn.finalText = text;
				}
			}
		} else if (record.type === 'agent_end' && Array.isArray(record.messages)) {
			for (let i = record.messages.length - 1; i >= 0; i--) {
				const msg = record.messages[i] as Record<string, unknown> | undefined;
				if (msg?.role === 'assistant') {
					const text = extractTextContent(msg.content).trim();
					if (text) {
						turn.finalText = text;
						break;
					}
				}
			}
		}

		if (record.type === 'tool_execution_start') {
			const id = typeof record.toolCallId === 'string' ? record.toolCallId : `tool_${Date.now()}`;
			const name = typeof record.toolName === 'string' ? record.toolName : 'tool';
			const args = (record.args as Record<string, unknown> | undefined) ?? undefined;
			turn.callbacks?.onToolStart?.({ id, name, args });
		} else if (record.type === 'tool_execution_end') {
			const id = typeof record.toolCallId === 'string' ? record.toolCallId : '';
			const name = typeof record.toolName === 'string' ? record.toolName : 'tool';
			const result = record.result as Record<string, unknown> | string | undefined;
			const output =
				typeof result === 'string'
					? result
					: extractTextContent(result?.content) ||
						(typeof result?.output === 'string' ? result.output : undefined);
			turn.callbacks?.onToolEnd?.({
				id,
				name,
				isError: record.isError === true,
				output,
			});
		}

		// Per Pi rpc.md: settle ONLY on `agent_settled` (not `agent_end`, which may be followed by retries/compaction/steer)
		if (record.type === 'agent_settled') {
			clearTimeout(turn.timer);
			this.activeTurn = undefined;
			const errorText = typeof record.error === 'string' ? record.error : undefined;
			turn.resolve({
				status: turn.aborted ? 'cancelled' : errorText ? 'failed' : 'completed',
				text: turn.finalText || turn.streamedText.trim(),
				error: errorText,
				sessionRef: this.sessionRef,
			});
			return;
		}

		if (record.type === 'error' && typeof record.message === 'string') {
			turn.callbacks?.onEvent?.({ type: 'pi.error', summary: record.message, raw: record });
		}
	}

	private handleExit(reason: string): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		this.child = undefined;
		this.rejectAllPending(new Error(reason));
		if (this.activeTurn) {
			const turn = this.activeTurn;
			this.activeTurn = undefined;
			clearTimeout(turn.timer);
			turn.resolve({
				status: turn.aborted ? 'cancelled' : 'failed',
				text: turn.finalText || turn.streamedText.trim(),
				error: turn.aborted ? undefined : reason,
				sessionRef: this.sessionRef,
			});
		}
	}

	private rejectAllPending(error: Error): void {
		for (const [id, entry] of this.pending.entries()) {
			clearTimeout(entry.timer);
			entry.reject(error);
			this.pending.delete(id);
		}
	}
}

export class PiRuntimeKernel implements WorkerRuntime {
	public readonly id = 'pi' as const;
	public readonly capabilities: RuntimeCapabilities = {
		persistent: true,
		steer: true,
		fork: true,
		customTools: true,
		switchModel: true,
	};

	private readonly binary: string;
	private readonly sessions = new Map<string, PiRpcSession>();

	public constructor(private readonly options: PiRuntimeKernelOptions = {}) {
		this.binary = resolvePiBinary(options.binary);
	}

	public async checkAvailability(): Promise<RuntimeAvailability> {
		try {
			const { stdout } = await execFileAsync(this.binary, ['--version'], { timeout: 5_000 });
			const version = stdout.trim();
			const bridge = await this.options.credentialBridge?.();
			if (bridge?.apiKey?.trim()) {
				return { available: true, version };
			}
			// Probe whether Pi has any configured model; if auth.json is empty, report unavailable for graceful fallback
			const modelCheck = await execFileAsync(this.binary, ['--list-models'], {
				timeout: 5_000,
			}).catch((err: { stdout?: string; stderr?: string }) => ({
				stdout: err.stdout ?? '',
				stderr: err.stderr ?? '',
			}));
			const combined = `${modelCheck.stdout}\n${modelCheck.stderr}`;
			if (/No models available/i.test(combined)) {
				return {
					available: false,
					version,
					reason:
						'Pi CLI 已安装但尚未配置任何模型认证（auth.json 为空），可先运行 `pi auth login` 或在设置中注入 API Key。',
				};
			}
			return { available: true, version };
		} catch (error) {
			return {
				available: false,
				reason: `未检测到可用的 Pi CLI：${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	public async startSession(options: StartSessionOptions): Promise<WorkerSessionHandle> {
		await this.disposeSession(options.sessionId);

		const bridge = await this.options.credentialBridge?.();
		const env: Record<string, string | undefined> = {
			...process.env,
			...bridge?.envVars,
			...options.env,
		};
		delete env.CODEWIZ_TASK_TOKEN;
		delete env.CODEWIZ_DAEMON_TOKEN;

		if (bridge?.apiKey?.trim()) {
			const provider = (bridge.provider ?? '').toLowerCase();
			if (provider === 'anthropic') {
				env.ANTHROPIC_API_KEY = bridge.apiKey;
			} else if (provider === 'openai') {
				env.OPENAI_API_KEY = bridge.apiKey;
			} else if (provider === 'google' || provider === 'gemini') {
				env.GEMINI_API_KEY = bridge.apiKey;
			}
		}

		const args: string[] = [...(this.options.extraArgs ?? []), '--mode', 'rpc'];
		if (this.options.sessionDir) {
			await fs.mkdir(this.options.sessionDir, { recursive: true });
			args.push('--session-dir', this.options.sessionDir);
		}
		if (this.options.agentDir) {
			await fs.mkdir(this.options.agentDir, { recursive: true });
			args.push('--agent-dir', this.options.agentDir);
		}
		if (options.forkFromSessionRef) {
			args.push('--fork', options.forkFromSessionRef);
		} else if (options.resumeSessionRef) {
			args.push('--session', options.resumeSessionRef);
		} else {
			args.push('--session-id', options.sessionId);
		}
		if (options.sessionName) {
			args.push('--name', options.sessionName);
		}
		if (options.readonly) {
			args.push('--tools', 'read,grep,find,ls');
		}
		const model = options.model?.trim() || bridge?.model?.trim();
		if (model) {
			args.push('--model', model);
		}
		if (options.systemPromptAppend?.trim()) {
			args.push('--append-system-prompt', options.systemPromptAppend.trim());
		}
		for (const extPath of this.options.extensionPaths ?? []) {
			args.push('--extension', extPath);
		}

		const session = new PiRpcSession(
			this.binary,
			args,
			options.cwd,
			env,
			this.options.commandTimeoutMs ?? 15_000,
			this.options.turnTimeoutMs ?? 600_000,
		);
		await session.start();
		this.sessions.set(options.sessionId, session);
		return {
			sessionId: options.sessionId,
			backend: 'pi',
			cwd: options.cwd,
			model,
			sessionRef: session.sessionRef,
		};
	}

	public async sendPrompt(
		sessionId: string,
		prompt: string,
		callbacks?: WorkerTurnCallbacks,
	): Promise<WorkerTurnResult> {
		const session = this.sessions.get(sessionId);
		if (!session) {
			throw new Error(`找不到活跃 Pi 会话：${sessionId}`);
		}
		return session.prompt(prompt, callbacks);
	}

	public async steer(
		sessionId: string,
		instruction: string,
	): Promise<{ accepted: boolean; reason?: string }> {
		const session = this.sessions.get(sessionId);
		if (!session) {
			return { accepted: false, reason: `找不到活跃 Pi 会话：${sessionId}` };
		}
		return session.steer(instruction);
	}

	public async followUp(
		sessionId: string,
		instruction: string,
	): Promise<{ accepted: boolean; reason?: string }> {
		const session = this.sessions.get(sessionId);
		if (!session) {
			return { accepted: false, reason: `找不到活跃 Pi 会话：${sessionId}` };
		}
		return session.followUp(instruction);
	}

	public async forkSession(
		sourceSessionRef: string,
		options: Omit<StartSessionOptions, 'forkFromSessionRef'>,
	): Promise<WorkerSessionHandle> {
		return this.startSession({
			...options,
			forkFromSessionRef: sourceSessionRef,
		});
	}

	public async switchModel(sessionId: string, model: string): Promise<void> {
		const session = this.sessions.get(sessionId);
		if (!session) {
			throw new Error(`找不到活跃 Pi 会话：${sessionId}`);
		}
		await session.setModel(model);
	}

	public async abort(sessionId: string): Promise<void> {
		await this.sessions.get(sessionId)?.abort();
	}

	public async disposeSession(sessionId: string): Promise<void> {
		const existing = this.sessions.get(sessionId);
		if (!existing) {
			return;
		}
		this.sessions.delete(sessionId);
		await existing.shutdown();
	}

	public async dispose(): Promise<void> {
		const all = [...this.sessions.values()];
		this.sessions.clear();
		await Promise.all(all.map((session) => session.shutdown()));
	}
}
