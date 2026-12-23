import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { SwarmBackend } from '@codewiz/shared';
import { LfJsonlParser, PiRuntimeKernel, type PiRuntimeKernelOptions } from './pi-kernel.js';
import {
	RuntimeRegistry,
	type RuntimeAvailability,
	type RuntimeCapabilities,
	type StartSessionOptions,
	type WorkerRuntime,
	type WorkerSessionHandle,
	type WorkerTurnCallbacks,
	type WorkerTurnResult,
} from './worker-runtime.js';

const execFileAsync = promisify(execFile);

interface JsonRpcPending {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface AppServerModelEntry {
	model: string;
	displayName?: string;
	hidden?: boolean;
	isDefault?: boolean;
}

const MODEL_OR_THREAD_RETRY_PATTERN =
	/model_not_found|model_not_in_accessible_catalog|model.+not supported|unsupported model|thread.+not found|unknown thread|no such thread/i;

/**
 * Shared persistent JSON-RPC App-Server runtime for Codex and TraeX.
 * Runs unrestricted (`danger-full-access` / `approvalPolicy: 'never'`) by default,
 * while retaining `read-only` for explicit read-only/verifier roles.
 */
export class AppServerWorkerRuntime implements WorkerRuntime {
	public readonly capabilities: RuntimeCapabilities = {
		persistent: true,
		steer: true,
		fork: false,
		customTools: false,
		switchModel: true,
	};

	private child?: ChildProcessWithoutNullStreams;
	private readonly parser = new LfJsonlParser();
	private readonly pending = new Map<number, JsonRpcPending>();
	private nextId = 1;
	private initialized = false;
	private closed = false;
	private stderrTail = '';
	private cachedModels?: AppServerModelEntry[];

	private readonly sessions = new Map<
		string,
		{
			threadId: string;
			cwd: string;
			model?: string;
			readonly?: boolean;
			systemPromptAppend?: string;
			turnId?: string;
			activeTurn?: {
				callbacks?: WorkerTurnCallbacks;
				text: string;
				resolve: (res: WorkerTurnResult) => void;
			};
		}
	>();

	public constructor(
		public readonly id: 'codex' | 'traex',
		private readonly binary: string,
	) {}

	public async checkAvailability(): Promise<RuntimeAvailability> {
		try {
			const { stdout } = await execFileAsync(this.binary, ['--version'], {
				timeout: 5_000,
				windowsHide: true,
			});
			return { available: true, version: stdout.trim() };
		} catch (error) {
			return {
				available: false,
				reason: `未检测到可用的 ${this.binary} CLI：${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	public async startSession(options: StartSessionOptions): Promise<WorkerSessionHandle> {
		await this.ensureConnected(options.cwd);
		const permissions = options.readonly
			? { sandbox: 'read-only', approvalPolicy: 'never' }
			: { sandbox: 'danger-full-access', approvalPolicy: 'never' };
		const resolvedModel = await this.resolveAccessibleModel(options.model);

		let threadId: string | undefined;
		if (options.resumeSessionRef) {
			try {
				const resumed = (await this.request(
					'thread/resume',
					{
						threadId: options.resumeSessionRef,
						...(resolvedModel ? { model: resolvedModel } : {}),
						cwd: options.cwd,
						...permissions,
					},
					10_000,
				)) as { thread?: { id?: string } };
				threadId = resumed?.thread?.id ?? options.resumeSessionRef;
			} catch {
				threadId = undefined;
			}
		}
		if (!threadId) {
			threadId = await this.startFreshThread({
				cwd: options.cwd,
				model: resolvedModel,
				readonly: options.readonly,
				systemPromptAppend: options.systemPromptAppend,
			});
		}

		this.sessions.set(options.sessionId, {
			threadId,
			cwd: options.cwd,
			model: resolvedModel,
			readonly: options.readonly,
			systemPromptAppend: options.systemPromptAppend,
		});
		return {
			sessionId: options.sessionId,
			backend: this.id,
			cwd: options.cwd,
			model: resolvedModel,
			sessionRef: threadId,
		};
	}

	public async sendPrompt(
		sessionId: string,
		prompt: string,
		callbacks?: WorkerTurnCallbacks,
	): Promise<WorkerTurnResult> {
		const session = this.sessions.get(sessionId);
		if (!session) {
			throw new Error(`找不到活跃 ${this.id} 会话：${sessionId}`);
		}
		await this.ensureConnected(session.cwd);

		const runOnce = async (): Promise<WorkerTurnResult> =>
			new Promise<WorkerTurnResult>((resolve, reject) => {
				session.activeTurn = { callbacks, text: '', resolve };
				this.request('turn/start', {
					threadId: session.threadId,
					cwd: session.cwd,
					input: [{ type: 'text', text: prompt, text_elements: [] }],
				})
					.then((res) => {
						const turnId = (res as { turn?: { id?: string } })?.turn?.id;
						if (turnId) {
							session.turnId = turnId;
						}
					})
					.catch((error: unknown) => {
						session.activeTurn = undefined;
						reject(error instanceof Error ? error : new Error(String(error)));
					});
			});

		let firstResult: WorkerTurnResult;
		try {
			firstResult = await runOnce();
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (!MODEL_OR_THREAD_RETRY_PATTERN.test(msg)) {
				throw error;
			}
			const recovered = await this.recoverSessionThread(session, msg);
			if (!recovered) {
				throw error;
			}
			return runOnce();
		}

		if (
			firstResult.status === 'failed' &&
			firstResult.error &&
			MODEL_OR_THREAD_RETRY_PATTERN.test(firstResult.error)
		) {
			const recovered = await this.recoverSessionThread(session, firstResult.error);
			if (recovered) {
				return runOnce();
			}
		}

		return firstResult;
	}

	private async startFreshThread(options: {
		cwd: string;
		model?: string;
		readonly?: boolean;
		systemPromptAppend?: string;
	}): Promise<string> {
		const permissions = options.readonly
			? { sandbox: 'read-only', approvalPolicy: 'never' }
			: { sandbox: 'danger-full-access', approvalPolicy: 'never' };
		const res = (await this.request('thread/start', {
			...(options.model ? { model: options.model } : {}),
			cwd: options.cwd,
			...permissions,
			...(options.systemPromptAppend ? { developerInstructions: options.systemPromptAppend } : {}),
		})) as { thread?: { id?: string } };
		const threadId = res?.thread?.id;
		if (!threadId) {
			throw new Error(`${this.id} app-server 未返回有效 thread.id`);
		}
		return threadId;
	}

	private async listModels(forceRefresh = false): Promise<AppServerModelEntry[]> {
		if (this.cachedModels && !forceRefresh) {
			return this.cachedModels;
		}
		const models: AppServerModelEntry[] = [];
		let cursor: string | undefined;
		try {
			do {
				const page = (await this.request(
					'model/list',
					cursor ? { limit: 100, cursor } : { limit: 100 },
					10_000,
				)) as {
					data?: Array<{
						model?: string;
						displayName?: string;
						hidden?: boolean;
						isDefault?: boolean;
					}>;
					nextCursor?: string | null;
				};
				for (const item of page?.data ?? []) {
					if (!item.hidden && item.model) {
						models.push({
							model: item.model,
							displayName: item.displayName,
							hidden: item.hidden,
							isDefault: item.isDefault,
						});
					}
				}
				cursor = page?.nextCursor || undefined;
			} while (cursor && models.length < 500);
			this.cachedModels = models;
			return models;
		} catch {
			return [];
		}
	}

	private async resolveAccessibleModel(
		requested?: string,
		options?: { forceRefresh?: boolean; excludeModel?: string },
	): Promise<string | undefined> {
		const models = await this.listModels(options?.forceRefresh ?? false);
		const trimmed = requested?.trim();
		if (trimmed && trimmed !== options?.excludeModel) {
			// If catalog is available, verify requested model is actually accessible;
			// otherwise keep requested verbatim.
			if (models.length === 0 || models.some((m) => m.model === trimmed)) {
				return trimmed;
			}
		}
		const candidates = models.filter((m) => m.model !== options?.excludeModel);
		const selected = candidates.find((m) => m.isDefault) ?? candidates[0];
		return selected?.model ?? trimmed;
	}

	private async recoverSessionThread(
		session: {
			threadId: string;
			cwd: string;
			model?: string;
			readonly?: boolean;
			systemPromptAppend?: string;
			turnId?: string;
		},
		errorMessage: string,
	): Promise<boolean> {
		const isModelError =
			/model_not_found|model_not_in_accessible_catalog|model.+not supported|unsupported model/i.test(
				errorMessage,
			);
		const nextModel = await this.resolveAccessibleModel(undefined, {
			forceRefresh: true,
			excludeModel: isModelError ? session.model : undefined,
		});
		if (isModelError && !nextModel) {
			return false;
		}
		try {
			const newThreadId = await this.startFreshThread({
				cwd: session.cwd,
				model: nextModel,
				readonly: session.readonly,
				systemPromptAppend: session.systemPromptAppend,
			});
			session.threadId = newThreadId;
			session.model = nextModel;
			session.turnId = undefined;
			return true;
		} catch {
			return false;
		}
	}

	public async steer(
		sessionId: string,
		instruction: string,
	): Promise<{ accepted: boolean; reason?: string }> {
		const session = this.sessions.get(sessionId);
		if (!session?.turnId) {
			return { accepted: false, reason: '当前无活跃轮次可 steer。' };
		}
		try {
			await this.request('turn/steer', {
				threadId: session.threadId,
				expectedTurnId: session.turnId,
				input: [{ type: 'text', text: instruction, text_elements: [] }],
			});
			return { accepted: true };
		} catch (error) {
			return { accepted: false, reason: error instanceof Error ? error.message : String(error) };
		}
	}

	public async switchModel(sessionId: string, model: string): Promise<void> {
		const session = this.sessions.get(sessionId);
		if (!session) {
			throw new Error(`找不到活跃 ${this.id} 会话：${sessionId}`);
		}
		session.model = model;
		// Restart thread on next session if needed; store new model preference
		await this.startSession({
			sessionId,
			cwd: session.cwd,
			model,
			readonly: session.readonly,
			systemPromptAppend: session.systemPromptAppend,
		});
	}

	public async abort(sessionId: string): Promise<void> {
		const session = this.sessions.get(sessionId);
		if (!session?.turnId) {
			return;
		}
		await this.request('turn/interrupt', {
			threadId: session.threadId,
			turnId: session.turnId,
		}).catch(() => undefined);
	}

	public async disposeSession(sessionId: string): Promise<void> {
		await this.abort(sessionId);
		this.sessions.delete(sessionId);
	}

	public async dispose(): Promise<void> {
		this.closed = true;
		this.initialized = false;
		this.cachedModels = undefined;
		for (const [id, entry] of this.pending.entries()) {
			clearTimeout(entry.timer);
			entry.reject(new Error(`${this.id} app-server 已关闭`));
			this.pending.delete(id);
		}
		this.sessions.clear();
		if (this.child && !this.child.killed) {
			this.child.kill();
		}
		this.child = undefined;
	}

	private async ensureConnected(cwd: string): Promise<void> {
		if (this.child && !this.closed && this.initialized) {
			return;
		}
		const env = { ...process.env };
		delete env.CODEWIZ_TASK_TOKEN;
		delete env.CODEWIZ_DAEMON_TOKEN;
		const child = spawn(this.binary, ['app-server', '--listen', 'stdio://'], {
			cwd,
			env,
			stdio: ['pipe', 'pipe', 'pipe'],
			windowsHide: true,
		});
		this.child = child;
		this.closed = false;
		this.stderrTail = '';

		child.stdout.on('data', (chunk: Buffer) => {
			this.parser.push(chunk, (record) => this.handleMessage(record));
		});
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk: string) => {
			this.stderrTail = (this.stderrTail + chunk).slice(-4_000);
		});
		child.once('exit', (code, signal) => {
			const reason = `${this.id} app-server 退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${this.stderrTail.trim() ? `: ${this.stderrTail.trim()}` : ''}`;
			this.closed = true;
			this.initialized = false;
			this.cachedModels = undefined;
			for (const [, entry] of this.pending) {
				clearTimeout(entry.timer);
				entry.reject(new Error(reason));
			}
			this.pending.clear();
			for (const session of this.sessions.values()) {
				if (session.activeTurn) {
					const active = session.activeTurn;
					session.activeTurn = undefined;
					active.resolve({ status: 'failed', text: active.text, error: reason });
				}
			}
		});

		await this.request('initialize', {
			clientInfo: { name: 'codewiz-daemon', title: 'CodeWiz Daemon', version: '0.1.0' },
			capabilities: { experimentalApi: true },
		});
		this.writeRaw({ jsonrpc: '2.0', method: 'initialized' });
		this.initialized = true;
	}

	private request(method: string, params?: unknown, timeoutMs = 30_000): Promise<unknown> {
		if (!this.child || this.closed) {
			return Promise.reject(new Error(`${this.id} app-server 未连接`));
		}
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`${this.id} app-server 请求超时：${method}`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			this.writeRaw({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
		});
	}

	private writeRaw(payload: unknown): void {
		if (this.child?.stdin.writable) {
			this.child.stdin.write(`${JSON.stringify(payload)}\n`);
		}
	}

	private handleMessage(msg: Record<string, unknown>): void {
		if (typeof msg.id === 'number' && !('method' in msg)) {
			const entry = this.pending.get(msg.id);
			if (!entry) {
				return;
			}
			this.pending.delete(msg.id);
			clearTimeout(entry.timer);
			const err = msg.error as { message?: string; code?: number } | undefined;
			if (err) {
				entry.reject(new Error(err.message || `RPC error ${err.code ?? -1}`));
			} else {
				entry.resolve(msg.result);
			}
			return;
		}

		// Auto-accept server approval requests in unrestricted mode
		if ('id' in msg && typeof msg.method === 'string') {
			this.writeRaw({ jsonrpc: '2.0', id: msg.id, result: { decision: 'accept' } });
			return;
		}

		const method = typeof msg.method === 'string' ? msg.method : '';
		const params = (msg.params as Record<string, unknown> | undefined) ?? {};
		const threadId =
			typeof params.threadId === 'string'
				? params.threadId
				: typeof (params.thread as Record<string, unknown> | undefined)?.id === 'string'
					? ((params.thread as Record<string, unknown>).id as string)
					: undefined;
		if (!threadId) {
			return;
		}
		const session = [...this.sessions.values()].find((item) => item.threadId === threadId);
		if (!session?.activeTurn) {
			return;
		}

		if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
			session.activeTurn.text += params.delta;
			session.activeTurn.callbacks?.onTextDelta?.(params.delta);
		} else if (method === 'item/completed') {
			const item = params.item as Record<string, unknown> | undefined;
			if (item?.type === 'agentMessage' && typeof item.text === 'string') {
				session.activeTurn.text = item.text;
			}
		} else if (method === 'turn/completed') {
			const turn = params.turn as Record<string, unknown> | undefined;
			const rawStatus = typeof turn?.status === 'string' ? turn.status : 'completed';
			const errMsg = (turn?.error as { message?: string } | undefined)?.message;
			const active = session.activeTurn;
			session.activeTurn = undefined;
			session.turnId = undefined;
			active.resolve({
				status:
					rawStatus === 'interrupted'
						? 'cancelled'
						: rawStatus === 'failed'
							? 'failed'
							: 'completed',
				text: active.text.trim(),
				error: errMsg,
				sessionRef: session.threadId,
			});
		}
	}
}

export interface GeminiMessage {
	role: 'user' | 'model';
	parts: Array<{ text: string }>;
}

export interface GeminiWorkerRuntimeOptions {
	getConfig?: () => Promise<{ apiKey: string; model?: string; baseUrl?: string } | undefined>;
	fetcher?: typeof fetch;
}

/**
 * Persistent multi-turn Gemini WorkerRuntime with in-memory history cloning (`fork`)
 * and steering queue injection.
 */
export class GeminiWorkerRuntime implements WorkerRuntime {
	public readonly id = 'gemini' as const;
	public readonly capabilities: RuntimeCapabilities = {
		persistent: true,
		steer: true,
		fork: true,
		customTools: false,
		switchModel: true,
	};

	private readonly sessions = new Map<
		string,
		{
			cwd: string;
			model: string;
			systemPrompt?: string;
			history: GeminiMessage[];
			steerQueue: string[];
			controller?: AbortController;
		}
	>();

	public constructor(private readonly options: GeminiWorkerRuntimeOptions = {}) {}

	public async checkAvailability(): Promise<RuntimeAvailability> {
		const cfg = await this.resolveConfig();
		if (!cfg.apiKey) {
			return { available: false, reason: '未配置 GEMINI_API_KEY 或应用内 Gemini API Key。' };
		}
		return { available: true, version: cfg.model };
	}

	public async startSession(options: StartSessionOptions): Promise<WorkerSessionHandle> {
		const cfg = await this.resolveConfig();
		const source = options.forkFromSessionRef
			? this.sessions.get(options.forkFromSessionRef)
			: options.resumeSessionRef
				? this.sessions.get(options.resumeSessionRef)
				: undefined;
		const model = options.model?.trim() || cfg.model;
		this.sessions.set(options.sessionId, {
			cwd: options.cwd,
			model,
			systemPrompt: options.systemPromptAppend ?? source?.systemPrompt,
			history: source ? source.history.map((m) => ({ role: m.role, parts: [...m.parts] })) : [],
			steerQueue: [],
		});
		return {
			sessionId: options.sessionId,
			backend: 'gemini',
			cwd: options.cwd,
			model,
			sessionRef: options.sessionId,
		};
	}

	public async sendPrompt(
		sessionId: string,
		prompt: string,
		callbacks?: WorkerTurnCallbacks,
	): Promise<WorkerTurnResult> {
		const session = this.sessions.get(sessionId);
		if (!session) {
			throw new Error(`找不到活跃 Gemini 会话：${sessionId}`);
		}
		const cfg = await this.resolveConfig();
		if (!cfg.apiKey) {
			return { status: 'failed', text: '', error: '未配置 Gemini API Key。' };
		}

		const steered = session.steerQueue.splice(0);
		const fullPrompt = steered.length ? `${prompt}\n\n[补充指引]\n${steered.join('\n')}` : prompt;
		session.history.push({ role: 'user', parts: [{ text: fullPrompt }] });

		const controller = new AbortController();
		session.controller = controller;
		const fetcher = this.options.fetcher ?? fetch;
		const url = `${cfg.baseUrl.replace(/\/$/, '')}/v1beta/models/${encodeURIComponent(session.model)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;

		try {
			const response = await fetcher(url, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				signal: controller.signal,
				body: JSON.stringify({
					...(session.systemPrompt
						? { systemInstruction: { parts: [{ text: session.systemPrompt }] } }
						: {}),
					contents: session.history,
				}),
			});
			const data = (await response.json()) as {
				candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
				error?: { message?: string };
			};
			if (!response.ok) {
				return {
					status: 'failed',
					text: '',
					error: data.error?.message ?? `Gemini API 错误 (${response.status})`,
				};
			}
			const text =
				data.candidates?.[0]?.content?.parts
					?.map((part) => part.text ?? '')
					.join('')
					.trim() ?? '';
			session.history.push({ role: 'model', parts: [{ text }] });
			if (text) {
				callbacks?.onTextDelta?.(text);
			}
			return { status: 'completed', text, sessionRef: sessionId };
		} catch (error) {
			return {
				status: controller.signal.aborted ? 'cancelled' : 'failed',
				text: '',
				error: error instanceof Error ? error.message : String(error),
			};
		} finally {
			session.controller = undefined;
		}
	}

	public async steer(
		sessionId: string,
		instruction: string,
	): Promise<{ accepted: boolean; reason?: string }> {
		const session = this.sessions.get(sessionId);
		if (!session) {
			return { accepted: false, reason: `找不到活跃 Gemini 会话：${sessionId}` };
		}
		session.steerQueue.push(instruction);
		return { accepted: true };
	}

	public async forkSession(
		sourceSessionRef: string,
		options: Omit<StartSessionOptions, 'forkFromSessionRef'>,
	): Promise<WorkerSessionHandle> {
		return this.startSession({ ...options, forkFromSessionRef: sourceSessionRef });
	}

	public async switchModel(sessionId: string, model: string): Promise<void> {
		const session = this.sessions.get(sessionId);
		if (!session) {
			throw new Error(`找不到活跃 Gemini 会话：${sessionId}`);
		}
		session.model = model;
	}

	public async abort(sessionId: string): Promise<void> {
		this.sessions.get(sessionId)?.controller?.abort();
	}

	public async disposeSession(sessionId: string): Promise<void> {
		this.sessions.get(sessionId)?.controller?.abort();
		this.sessions.delete(sessionId);
	}

	public async dispose(): Promise<void> {
		for (const session of this.sessions.values()) {
			session.controller?.abort();
		}
		this.sessions.clear();
	}

	private async resolveConfig(): Promise<{ apiKey: string; model: string; baseUrl: string }> {
		const provided = await this.options.getConfig?.();
		const apiKey =
			provided?.apiKey?.trim() ||
			process.env.GEMINI_API_KEY?.trim() ||
			process.env.GOOGLE_API_KEY?.trim() ||
			'';
		return {
			apiKey,
			model: provided?.model?.trim() || 'gemini-2.5-pro',
			baseUrl: provided?.baseUrl?.trim() || 'https://generativelanguage.googleapis.com',
		};
	}
}

export function resolveNativeBinary(backend: 'codex' | 'traex'): string {
	if (backend === 'codex') {
		return process.env.CODEWIZ_CODEX_PATH?.trim() || 'codex';
	}
	if (process.env.CODEWIZ_TRAEX_PATH?.trim()) {
		return process.env.CODEWIZ_TRAEX_PATH.trim();
	}
	const localTraex = path.join(homedir(), '.local', 'bin', 'traex');
	return existsSync(localTraex) ? localTraex : 'traex';
}

export function createDefaultRuntimeRegistry(options?: {
	pi?: PiRuntimeKernelOptions;
	codexBinary?: string;
	traexBinary?: string;
	gemini?: GeminiWorkerRuntimeOptions;
	defaultOrder?: SwarmBackend[];
}): RuntimeRegistry {
	return new RuntimeRegistry(
		[
			new PiRuntimeKernel(options?.pi),
			new AppServerWorkerRuntime('codex', options?.codexBinary ?? resolveNativeBinary('codex')),
			new AppServerWorkerRuntime('traex', options?.traexBinary ?? resolveNativeBinary('traex')),
			new GeminiWorkerRuntime(options?.gemini),
		],
		options?.defaultOrder ?? ['pi', 'codex', 'traex', 'gemini'],
	);
}
