import {
	type AppStateSnapshot,
	type ClientCommand,
	type CodeWizBridge,
	type CommandResult,
	type ConnectionListener,
	type ConnectionStatus,
	type HostNativeAction,
	type PlatformCapabilities,
	type StateListener,
	type StatePatch,
	type StreamFrame,
	type StreamListener,
	type StreamTopic,
	type WsEventEnvelope,
} from './types.js';

interface VsCodeApiLike {
	postMessage(message: unknown): void;
	getState?(): unknown;
	setState?(state: unknown): void;
}

interface VsCodeWindowLike {
	acquireVsCodeApi?: () => VsCodeApiLike;
}

let cachedVsCodeApi: VsCodeApiLike | undefined;

export function isVsCodeHost(): boolean {
	if (typeof window === 'undefined') {
		return false;
	}
	return typeof (window as unknown as VsCodeWindowLike).acquireVsCodeApi === 'function';
}

function getSingletonVsCodeApi(): VsCodeApiLike | undefined {
	if (cachedVsCodeApi) {
		return cachedVsCodeApi;
	}
	if (!isVsCodeHost()) {
		return undefined;
	}
	cachedVsCodeApi = (window as unknown as VsCodeWindowLike).acquireVsCodeApi?.();
	return cachedVsCodeApi;
}

const VSCODE_CAPABILITIES: PlatformCapabilities = {
	platform: 'vscode',
	nativeFilePicker: true,
	editorSelection: true,
	editorDiff: true,
	systemTray: false,
	osPermissions: false,
	remotePairing: false,
};

export interface VsCodeBridgeOptions {
	readyMessage?: Record<string, unknown>;
}

/**
 * VS Code Webview bridge:
 * Wraps the singleton `acquireVsCodeApi()` channel and translates both
 * unified envelopes (`state/full`, `state/patch`, `stream/event`) and legacy
 * CodeWiz sidebar/workbench messages (`webview/state`, `state`, `webview/error`).
 */
export class VsCodeBridge implements CodeWizBridge {
	public readonly capabilities: PlatformCapabilities = VSCODE_CAPABILITIES;

	private readonly api: VsCodeApiLike | undefined;
	private readonly readyMessage: Record<string, unknown>;
	private status: ConnectionStatus = 'disconnected';
	private state: AppStateSnapshot = { rev: 0 };
	private connected = false;

	private readonly stateListeners = new Set<StateListener>();
	private readonly connectionListeners = new Set<ConnectionListener>();
	private readonly streamListeners = new Map<StreamTopic, Set<StreamListener>>();

	public constructor(options: VsCodeBridgeOptions = {}) {
		this.api = getSingletonVsCodeApi();
		this.readyMessage = options.readyMessage ?? { type: 'webview/ready' };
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
		if (!bucket) {
			bucket = new Set();
			this.streamListeners.set(topic, bucket);
		}
		bucket.add(listener);
		return () => {
			bucket?.delete(listener);
			if (bucket && bucket.size === 0) {
				this.streamListeners.delete(topic);
			}
		};
	}

	public async connect(): Promise<void> {
		if (this.connected || typeof window === 'undefined') {
			return;
		}
		this.connected = true;
		window.addEventListener('message', this.handleWindowMessage);
		this.setStatus(
			this.api ? 'connected' : 'error',
			this.api ? undefined : '未检测到 VS Code Webview API',
		);
		this.api?.postMessage(this.readyMessage);
	}

	public dispose(): void {
		if (this.connected && typeof window !== 'undefined') {
			window.removeEventListener('message', this.handleWindowMessage);
		}
		this.connected = false;
		this.stateListeners.clear();
		this.connectionListeners.clear();
		this.streamListeners.clear();
		this.setStatus('disconnected');
	}

	public async dispatch<T = unknown>(command: ClientCommand): Promise<CommandResult<T>> {
		if (!this.api) {
			return { ok: false, error: 'VS Code Webview API 不可用。' };
		}
		this.api.postMessage(command);
		return { ok: true };
	}

	public async invokeHost<T = unknown>(action: HostNativeAction): Promise<T> {
		if (!this.api) {
			throw new Error('VS Code Webview API 不可用。');
		}
		switch (action.type) {
			case 'capture-editor-selection':
				this.api.postMessage({ type: 'context/add-editor' });
				return undefined as T;
			case 'open-editor-diff':
				this.api.postMessage({
					type: 'task/open-diff',
					taskId: action.taskId,
					filePath: action.filePath,
				});
				return undefined as T;
			case 'pick-files':
				this.api.postMessage({ type: 'add-context-files' });
				return undefined as T;
			default:
				this.api.postMessage({ type: 'host/action', action });
				return undefined as T;
		}
	}

	private readonly handleWindowMessage = (event: MessageEvent<unknown>): void => {
		const data = event.data;
		if (!data || typeof data !== 'object') {
			return;
		}
		const msg = data as Record<string, unknown>;
		const type = typeof msg.type === 'string' ? msg.type : '';

		// Legacy Sidebar full state
		if (type === 'webview/state' && msg.state && typeof msg.state === 'object') {
			this.applyPatch({
				rev: this.state.rev + 1,
				kind: 'full',
				data: msg.state as Record<string, unknown>,
			});
			return;
		}
		// Legacy Workbench snapshot
		if (type === 'state' && msg.snapshot && typeof msg.snapshot === 'object') {
			this.applyPatch({
				rev: this.state.rev + 1,
				kind: 'delta',
				data: msg.snapshot as Record<string, unknown>,
			});
			return;
		}
		// Unified state envelopes
		if (type === 'state/full' && msg.payload && typeof msg.payload === 'object') {
			this.applyPatch({
				rev: typeof msg.rev === 'number' ? msg.rev : this.state.rev + 1,
				kind: 'full',
				data: msg.payload as Record<string, unknown>,
			});
			return;
		}
		if (type === 'state/patch' && msg.payload && typeof msg.payload === 'object') {
			this.applyPatch({
				rev: typeof msg.rev === 'number' ? msg.rev : this.state.rev + 1,
				kind: 'delta',
				section: typeof msg.section === 'string' ? msg.section : undefined,
				data: msg.payload as Record<string, unknown>,
			});
			return;
		}
		if (type === 'webview/error' || type === 'error') {
			const message = typeof msg.message === 'string' ? msg.message : '操作失败';
			this.setStatus('error', message);
			return;
		}
		if (type === 'stream/event') {
			const topic = typeof msg.channel === 'string' ? msg.channel : 'swarm-events';
			const envelope: WsEventEnvelope = {
				seq: typeof msg.seq === 'number' ? msg.seq : 0,
				channel: topic,
				type: typeof msg.eventType === 'string' ? msg.eventType : type,
				ts: typeof msg.ts === 'number' ? msg.ts : Date.now(),
				payload: msg.payload,
			};
			this.emitStream(topic, { topic, kind: 'json', envelope, data: envelope.payload });
		}
	};

	private applyPatch(patch: StatePatch): void {
		if (patch.kind === 'full') {
			this.state = { ...patch.data, rev: patch.rev };
		} else if (patch.section) {
			const existing = this.state[patch.section];
			const nextSection =
				existing && typeof existing === 'object' && !Array.isArray(existing)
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

	private setStatus(status: ConnectionStatus, error?: string): void {
		this.status = status;
		for (const listener of this.connectionListeners) {
			listener(status, error);
		}
	}
}
