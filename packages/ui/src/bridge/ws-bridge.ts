import {
	decodeBinaryFrameHeader,
	type AppStateSnapshot,
	type ClientCommand,
	type CodeWizBridge,
	type CommandResult,
	type ConnectionListener,
	type ConnectionStatus,
	type PlatformCapabilities,
	type StateListener,
	type StatePatch,
	type StreamFrame,
	type StreamListener,
	type StreamTopic,
	type WsEventEnvelope,
} from './types.js';

export interface WsBridgeOptions {
	httpUrl: string;
	wsUrl?: string;
	token?: string;
	capabilities?: Partial<PlatformCapabilities>;
	requestTimeoutMs?: number;
	reconnectMinDelayMs?: number;
	reconnectMaxDelayMs?: number;
	heartbeatIntervalMs?: number;
}

const DEFAULT_WEB_CAPABILITIES: PlatformCapabilities = {
	platform: 'web',
	nativeFilePicker: false,
	editorSelection: false,
	editorDiff: false,
	systemTray: false,
	osPermissions: false,
	remotePairing: true,
};

function deriveWsUrl(httpUrl: string): string {
	const parsed = new URL(httpUrl);
	parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
	parsed.pathname = '/ws';
	parsed.search = '';
	return parsed.toString();
}

export class WsBridge implements CodeWizBridge {
	public readonly capabilities: PlatformCapabilities;

	private readonly httpUrl: string;
	private readonly wsUrl: string;
	private readonly token?: string;
	private readonly requestTimeoutMs: number;
	private readonly reconnectMinDelayMs: number;
	private readonly reconnectMaxDelayMs: number;
	private readonly heartbeatIntervalMs: number;

	private socket: WebSocket | null = null;
	private status: ConnectionStatus = 'disconnected';
	private state: AppStateSnapshot = { rev: 0 };
	private lastSeq = 0;
	private disposed = false;
	private reconnectAttempts = 0;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

	private readonly stateListeners = new Set<StateListener>();
	private readonly connectionListeners = new Set<ConnectionListener>();
	private readonly streamListeners = new Map<StreamTopic, Set<StreamListener>>();

	public constructor(options: WsBridgeOptions) {
		this.httpUrl = options.httpUrl.replace(/\/+$/, '');
		this.wsUrl = options.wsUrl ?? deriveWsUrl(this.httpUrl);
		this.token = options.token;
		this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
		this.reconnectMinDelayMs = options.reconnectMinDelayMs ?? 500;
		this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 15_000;
		this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
		this.capabilities = {
			...DEFAULT_WEB_CAPABILITIES,
			...options.capabilities,
		};
	}

	public getConnectionStatus(): ConnectionStatus {
		return this.status;
	}

	public onConnectionChange(listener: ConnectionListener): () => void {
		this.connectionListeners.add(listener);
		return () => {
			this.connectionListeners.delete(listener);
		};
	}

	public getState(): AppStateSnapshot {
		return this.state;
	}

	public subscribe(listener: StateListener): () => void {
		this.stateListeners.add(listener);
		return () => {
			this.stateListeners.delete(listener);
		};
	}

	public subscribeStream(topic: StreamTopic, listener: StreamListener): () => void {
		let bucket = this.streamListeners.get(topic);
		const isNewTopic = !bucket;
		if (!bucket) {
			bucket = new Set();
			this.streamListeners.set(topic, bucket);
		}
		bucket.add(listener);
		if (isNewTopic) {
			this.sendWsJson({ type: 'subscribe', topics: [topic], sinceSeq: this.lastSeq });
		}
		return () => {
			const current = this.streamListeners.get(topic);
			if (!current) {
				return;
			}
			current.delete(listener);
			if (current.size === 0) {
				this.streamListeners.delete(topic);
				this.sendWsJson({ type: 'unsubscribe', topics: [topic] });
			}
		};
	}

	public sendStream(topic: StreamTopic, payload: Record<string, unknown> | ArrayBuffer): void {
		if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
			return;
		}
		if (payload instanceof ArrayBuffer) {
			this.socket.send(payload);
			return;
		}
		this.sendWsJson({ type: 'stream', topic, payload });
	}

	public async connect(): Promise<void> {
		this.disposed = false;
		if (
			this.socket &&
			(this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)
		) {
			return;
		}
		this.setStatus(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting');

		// Best-effort initial snapshot sync over HTTP before/alongside WS upgrade.
		void this.syncInitialState();

		await new Promise<void>((resolve) => {
			let settled = false;
			const finish = () => {
				if (!settled) {
					settled = true;
					resolve();
				}
			};

			const ws = new WebSocket(this.wsUrl);
			ws.binaryType = 'arraybuffer';
			this.socket = ws;

			ws.onopen = () => {
				if (this.disposed) {
					ws.close();
					finish();
					return;
				}
				this.reconnectAttempts = 0;
				this.setStatus('connected');
				// Authenticate via hello frame rather than placing long-lived tokens in URL query strings.
				this.sendWsJson({
					type: 'hello',
					token: this.token,
					sinceSeq: this.lastSeq,
					topics: [...this.streamListeners.keys()],
				});
				this.startHeartbeat();
				finish();
			};

			ws.onmessage = (event) => {
				this.handleWsMessage(event.data);
			};

			ws.onerror = () => {
				this.setStatus('error', 'WebSocket 连接异常');
				finish();
			};

			ws.onclose = () => {
				this.stopHeartbeat();
				if (this.socket === ws) {
					this.socket = null;
				}
				if (!this.disposed) {
					this.scheduleReconnect();
				} else {
					this.setStatus('disconnected');
				}
				finish();
			};
		});
	}

	public dispose(): void {
		this.disposed = true;
		this.stopHeartbeat();
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.socket) {
			this.socket.close();
			this.socket = null;
		}
		this.stateListeners.clear();
		this.connectionListeners.clear();
		this.streamListeners.clear();
		this.setStatus('disconnected');
	}

	public async dispatch<T = unknown>(command: ClientCommand): Promise<CommandResult<T>> {
		try {
			const data = await this.routeCommand<T>(command);
			return { ok: true, data };
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	public async request<T>(
		method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
		path: string,
		body?: unknown,
	): Promise<T> {
		const headers: Record<string, string> = {
			'content-type': 'application/json',
		};
		if (this.token) {
			headers.authorization = `Bearer ${this.token}`;
		}
		const response = await fetch(`${this.httpUrl}${path}`, {
			method,
			headers,
			body: body !== undefined ? JSON.stringify(body) : undefined,
			signal: AbortSignal.timeout(this.requestTimeoutMs),
		});
		const text = await response.text();
		const parsed: unknown = text ? JSON.parse(text) : undefined;
		if (!response.ok) {
			const message =
				parsed &&
				typeof parsed === 'object' &&
				'error' in parsed &&
				typeof parsed.error === 'string'
					? parsed.error
					: `请求失败 (${response.status})`;
			throw new Error(message);
		}
		return parsed as T;
	}

	private async syncInitialState(): Promise<void> {
		try {
			const snapshot = await this.request<Record<string, unknown>>('GET', '/v1/state');
			if (snapshot && typeof snapshot === 'object') {
				this.applyPatch({
					rev: typeof snapshot.rev === 'number' ? snapshot.rev : this.state.rev + 1,
					kind: 'full',
					data: snapshot,
				});
			}
		} catch {
			// Fallback: daemon may only expose /v1/tasks before full gateway upgrade.
			try {
				const taskState = await this.request<{ workspaceRoot?: string; tasks?: unknown[] }>(
					'GET',
					'/v1/tasks',
				);
				this.applyPatch({
					rev: this.state.rev + 1,
					kind: 'delta',
					section: 'tasks',
					data: {
						workspaceRoot: taskState.workspaceRoot,
						tasks: taskState.tasks ?? [],
					},
				});
			} catch {
				// Ignore initial sync failure; WS hello or reconnect will recover.
			}
		}
	}

	private async routeCommand<T>(command: ClientCommand): Promise<T> {
		switch (command.type) {
			case 'state/sync': {
				const qs = typeof command.sinceSeq === 'number' ? `?sinceSeq=${command.sinceSeq}` : '';
				const snapshot = await this.request<Record<string, unknown>>('GET', `/v1/state${qs}`);
				this.applyPatch({
					rev: typeof snapshot.rev === 'number' ? snapshot.rev : this.state.rev + 1,
					kind: 'full',
					data: snapshot,
				});
				return snapshot as T;
			}
			case 'task/cancel':
				return this.request<T>(
					'POST',
					`/v1/tasks/${encodeURIComponent(String(command.taskId))}/cancel`,
					{},
				);
			case 'task/reconcile':
				return this.request<T>(
					'POST',
					`/v1/tasks/${encodeURIComponent(String(command.taskId))}/reconcile`,
					{},
				);
			case 'task/review':
				return this.request<T>(
					'POST',
					`/v1/tasks/${encodeURIComponent(String(command.taskId))}/review`,
					{
						backend: command.backend,
					},
				);
			case 'task/merge-worktree':
				return this.request<T>(
					'POST',
					`/v1/tasks/${encodeURIComponent(String(command.taskId))}/merge`,
					{},
				);
			case 'task/discard-worktree':
				return this.request<T>(
					'POST',
					`/v1/tasks/${encodeURIComponent(String(command.taskId))}/discard`,
					{},
				);
			case 'task/approval-response':
				return this.request<T>(
					'POST',
					`/v1/tasks/${encodeURIComponent(String(command.taskId))}/approval`,
					{
						approvalId: command.approvalId,
						approved: command.approved,
					},
				);
			case 'swarm/post':
				return this.request<T>('POST', '/v1/swarm/messages', {
					channelId: command.channelId,
					text: command.text,
					kind: command.kind,
					backend: command.backend,
					permissionMode: command.permissionMode,
				});
			case 'swarm/spawn':
				return this.request<T>('POST', '/v1/swarm/members', command);
			case 'swarm/kill':
				return this.request<T>(
					'DELETE',
					`/v1/swarm/members/${encodeURIComponent(String(command.name))}`,
				);
			case 'swarm/switch-model':
				return this.request<T>(
					'PATCH',
					`/v1/swarm/members/${encodeURIComponent(String(command.name))}/model`,
					{ model: command.model, backend: command.backend },
				);
			case 'swarm/create-channel':
				return this.request<T>('POST', '/v1/swarm/channels', {
					name: command.name,
					description: command.description,
				});
			case 'skydive/start':
				return this.request<T>('POST', '/v1/skydive/sessions', command.options ?? {});
			case 'skydive/act':
				return this.request<T>(
					'POST',
					`/v1/skydive/sessions/${encodeURIComponent(String(command.sessionId))}/action`,
					command.action,
				);
			case 'skydive/mode':
				return this.request<T>(
					'POST',
					`/v1/skydive/sessions/${encodeURIComponent(String(command.sessionId))}/mode`,
					{ mode: command.mode },
				);
			case 'skydive/stop':
				return this.request<T>(
					'POST',
					command.sessionId
						? `/v1/skydive/sessions/${encodeURIComponent(String(command.sessionId))}/stop`
						: '/v1/skydive/stop',
					{},
				);
			case 'skydive/emergency-stop':
				return this.request<T>('POST', '/v1/skydive/emergency-stop', {});
			case 'remote/pair':
				return this.request<T>('POST', '/v1/remote/pair', { scopes: command.scopes });
			case 'remote/revoke':
				return this.request<T>('POST', '/v1/remote/revoke', { deviceId: command.deviceId });
			case 'context/add':
				return this.request<T>('POST', '/v1/context/entries', command.entry);
			case 'context/remove':
				return this.request<T>(
					'DELETE',
					`/v1/context/entries/${encodeURIComponent(String(command.id))}`,
				);
			case 'context/clear':
				return this.request<T>('DELETE', '/v1/context/entries');
			case 'settings/save':
				return this.request<T>('PUT', '/v1/settings', command.settings);
			default:
				return this.request<T>('POST', '/v1/commands', command);
		}
	}

	private handleWsMessage(raw: unknown): void {
		if (raw instanceof ArrayBuffer) {
			const { header, payload } = decodeBinaryFrameHeader(raw);
			const topic: StreamTopic = header?.kind === 'audio' ? 'live-audio' : 'live-screen';
			if (header && header.seq > this.lastSeq) {
				this.lastSeq = header.seq;
			}
			this.emitStream(topic, { topic, kind: 'binary', header, payload, raw });
			return;
		}
		if (typeof raw !== 'string') {
			return;
		}
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			return;
		}
		if (parsed.type === 'pong') {
			return;
		}
		if (parsed.type === 'snapshot' && parsed.snapshot && typeof parsed.snapshot === 'object') {
			const snap = parsed.snapshot as Record<string, unknown>;
			const rev =
				typeof snap.rev === 'number'
					? snap.rev
					: typeof snap.seq === 'number'
						? snap.seq
						: this.state.rev + 1;
			if (rev > this.lastSeq) {
				this.lastSeq = rev;
			}
			this.applyPatch({
				rev,
				kind: 'full',
				data: snap,
			});
			return;
		}
		if (parsed.type === 'event' && parsed.envelope && typeof parsed.envelope === 'object') {
			const env = parsed.envelope as Record<string, unknown>;
			const seq = typeof env.seq === 'number' ? env.seq : this.lastSeq;
			if (seq > this.lastSeq) {
				this.lastSeq = seq;
			}
			const topic = typeof env.topic === 'string' ? env.topic : 'swarm-events';
			const evType = typeof env.type === 'string' ? env.type : 'event';
			const payload = env.payload;
			const normalized: WsEventEnvelope = {
				seq,
				channel: topic === 'swarm' ? 'swarm-events' : topic === 'skydive' ? 'live-screen' : topic,
				type: evType,
				ts: typeof env.timestamp === 'number' ? env.timestamp : Date.now(),
				payload,
			};
			this.emitStream(normalized.channel, {
				topic: normalized.channel,
				kind: 'json',
				envelope: normalized,
				data: payload,
			});
			if (
				evType === 'swarm.snapshot' ||
				evType === 'swarm.message' ||
				evType === 'context.updated' ||
				evType === 'remote.devices' ||
				evType === 'remote.pairing' ||
				evType === 'remote.toggled' ||
				evType.startsWith('skydive.')
			) {
				void this.syncInitialState();
			}
			return;
		}
		if (typeof parsed.seq === 'number' && parsed.seq > this.lastSeq) {
			this.lastSeq = parsed.seq;
		}
		if (parsed.type === 'state/full' && parsed.payload && typeof parsed.payload === 'object') {
			this.applyPatch({
				rev: typeof parsed.rev === 'number' ? parsed.rev : this.state.rev + 1,
				kind: 'full',
				data: parsed.payload as Record<string, unknown>,
			});
			return;
		}
		if (parsed.type === 'state/patch' && parsed.payload && typeof parsed.payload === 'object') {
			this.applyPatch({
				rev: typeof parsed.rev === 'number' ? parsed.rev : this.state.rev + 1,
				kind: 'delta',
				section: typeof parsed.section === 'string' ? parsed.section : undefined,
				data: parsed.payload as Record<string, unknown>,
			});
			return;
		}
		const channel = typeof parsed.channel === 'string' ? parsed.channel : 'swarm-events';
		const envelope: WsEventEnvelope = {
			seq: typeof parsed.seq === 'number' ? parsed.seq : this.lastSeq,
			channel,
			type: typeof parsed.type === 'string' ? parsed.type : 'event',
			ts: typeof parsed.ts === 'number' ? parsed.ts : Date.now(),
			payload: parsed.payload,
		};
		this.emitStream(channel, { topic: channel, kind: 'json', envelope, data: envelope.payload });
	}

	private applyPatch(patch: StatePatch): void {
		if (patch.kind === 'full') {
			this.state = { ...patch.data, rev: patch.rev };
		} else if (patch.section) {
			const existing = this.state[patch.section];
			const nextSection =
				existing &&
				typeof existing === 'object' &&
				!Array.isArray(existing) &&
				!Array.isArray(patch.data)
					? { ...(existing as Record<string, unknown>), ...patch.data }
					: patch.data;
			this.state = { ...this.state, [patch.section]: nextSection, rev: patch.rev };
		} else {
			this.state = { ...this.state, ...patch.data, rev: patch.rev };
		}
		for (const listener of this.stateListeners) {
			listener(this.state, patch);
		}
	}

	private emitStream(topic: StreamTopic, frame: StreamFrame): void {
		const bucket = this.streamListeners.get(topic);
		if (!bucket) {
			return;
		}
		for (const listener of bucket) {
			listener(frame);
		}
	}

	private sendWsJson(payload: Record<string, unknown>): void {
		if (this.socket && this.socket.readyState === WebSocket.OPEN) {
			this.socket.send(JSON.stringify(payload));
		}
	}

	private setStatus(status: ConnectionStatus, error?: string): void {
		this.status = status;
		for (const listener of this.connectionListeners) {
			listener(status, error);
		}
	}

	private startHeartbeat(): void {
		this.stopHeartbeat();
		this.heartbeatTimer = setInterval(() => {
			this.sendWsJson({ type: 'ping', ts: Date.now() });
		}, this.heartbeatIntervalMs);
	}

	private stopHeartbeat(): void {
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
	}

	private scheduleReconnect(): void {
		if (this.reconnectTimer || this.disposed) {
			return;
		}
		this.reconnectAttempts += 1;
		this.setStatus('reconnecting');
		const base = Math.min(
			this.reconnectMaxDelayMs,
			this.reconnectMinDelayMs * 2 ** (this.reconnectAttempts - 1),
		);
		const jitter = Math.floor(Math.random() * Math.min(400, base * 0.25));
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			void this.connect();
		}, base + jitter);
	}
}
