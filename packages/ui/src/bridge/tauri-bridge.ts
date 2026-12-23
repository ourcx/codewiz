import {
	type AppStateSnapshot,
	type ClientCommand,
	type CodeWizBridge,
	type CommandResult,
	type ConnectionListener,
	type ConnectionStatus,
	type DaemonConnectionInfo,
	type HostNativeAction,
	type PlatformCapabilities,
	type StateListener,
	type StreamListener,
	type StreamTopic,
} from './types.js';
import { WsBridge } from './ws-bridge.js';

type TauriInvokeFn = <T = unknown>(command: string, args?: Record<string, unknown>) => Promise<T>;

interface TauriWindowLike {
	__TAURI_INTERNALS__?: { invoke?: TauriInvokeFn };
	__TAURI__?: { core?: { invoke?: TauriInvokeFn } };
}

export function getTauriInvoke(): TauriInvokeFn | undefined {
	if (typeof window === 'undefined') {
		return undefined;
	}
	const win = window as unknown as TauriWindowLike;
	return win.__TAURI_INTERNALS__?.invoke ?? win.__TAURI__?.core?.invoke;
}

export function isTauriHost(): boolean {
	return typeof getTauriInvoke() === 'function';
}

export async function invokeTauriCommand<T = unknown>(
	command: string,
	args?: Record<string, unknown>,
): Promise<T> {
	const invoke = getTauriInvoke();
	if (!invoke) {
		throw new Error(`Tauri runtime unavailable while invoking "${command}".`);
	}
	return invoke<T>(command, args);
}

export interface TauriBridgeOptions {
	daemonInfo?: DaemonConnectionInfo;
	fallbackHttpUrl?: string;
}

const TAURI_CAPABILITIES: PlatformCapabilities = {
	platform: 'tauri',
	nativeFilePicker: true,
	editorSelection: false,
	editorDiff: false,
	systemTray: true,
	osPermissions: true,
	remotePairing: true,
};

/**
 * Tauri desktop bridge:
 * - Resolves local daemon URL + ephemeral token via Rust `get_daemon_info` IPC
 * - Delegates all state/command/stream traffic directly to local `WsBridge` (avoiding Rust IPC overhead on high-FPS frames)
 * - Routes OS-native capabilities (file dialogs, permission checks, tray badge, emergency stop) to Tauri Rust commands
 */
export class TauriBridge implements CodeWizBridge {
	public readonly capabilities: PlatformCapabilities = TAURI_CAPABILITIES;

	private readonly explicitInfo?: DaemonConnectionInfo;
	private readonly fallbackHttpUrl: string;
	private wsBridge: WsBridge | null = null;
	private status: ConnectionStatus = 'disconnected';
	private disposed = false;
	private connectGeneration = 0;

	private readonly stateListeners = new Set<StateListener>();
	private readonly connectionListeners = new Set<ConnectionListener>();
	private readonly streamListeners = new Map<StreamTopic, Set<StreamListener>>();
	private readonly innerUnsubs: Array<() => void> = [];
	private readonly innerTopicUnsubs = new Map<StreamTopic, () => void>();

	public constructor(options: TauriBridgeOptions = {}) {
		this.explicitInfo = options.daemonInfo;
		this.fallbackHttpUrl = options.fallbackHttpUrl ?? 'http://127.0.0.1:4876';
	}

	public getConnectionStatus(): ConnectionStatus {
		return this.wsBridge?.getConnectionStatus() ?? this.status;
	}

	public onConnectionChange(listener: ConnectionListener): () => void {
		this.connectionListeners.add(listener);
		return () => {
			this.connectionListeners.delete(listener);
		};
	}

	public getState(): AppStateSnapshot {
		return this.wsBridge?.getState() ?? { rev: 0 };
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
		if (isNewTopic && this.wsBridge) {
			this.attachInnerTopicForwarder(this.wsBridge, topic);
		}
		return () => {
			const current = this.streamListeners.get(topic);
			if (!current) {
				return;
			}
			current.delete(listener);
			if (current.size === 0) {
				this.streamListeners.delete(topic);
				const innerUnsub = this.innerTopicUnsubs.get(topic);
				if (innerUnsub) {
					innerUnsub();
					this.innerTopicUnsubs.delete(topic);
				}
			}
		};
	}

	public sendStream(topic: StreamTopic, payload: Record<string, unknown> | ArrayBuffer): void {
		this.wsBridge?.sendStream(topic, payload);
	}

	public async connect(): Promise<void> {
		this.disposed = false;
		const generation = ++this.connectGeneration;
		// Tear down any previous inner WsBridge and listeners before reconnecting
		// (e.g. after daemon restart with a new ephemeral token or React StrictMode remount).
		this.teardownInnerBridge();
		this.emitConnection('connecting');

		let info: DaemonConnectionInfo;
		try {
			info = await this.resolveDaemonInfo();
		} catch (error) {
			if (!this.disposed && generation === this.connectGeneration) {
				this.emitConnection('error', error instanceof Error ? error.message : String(error));
			}
			return;
		}
		if (this.disposed || generation !== this.connectGeneration) {
			return;
		}

		const ws = new WsBridge({
			httpUrl: info.httpUrl,
			wsUrl: info.wsUrl,
			token: info.token,
			capabilities: TAURI_CAPABILITIES,
		});
		this.wsBridge = ws;

		this.innerUnsubs.push(
			ws.onConnectionChange((nextStatus, error) => {
				if (this.wsBridge === ws) {
					this.emitConnection(nextStatus, error);
				}
			}),
			ws.subscribe((state, patch) => {
				if (this.wsBridge !== ws) {
					return;
				}
				for (const listener of this.stateListeners) {
					listener(state, patch);
				}
			}),
		);
		for (const topic of this.streamListeners.keys()) {
			this.attachInnerTopicForwarder(ws, topic);
		}

		await ws.connect();
	}

	public dispose(): void {
		this.disposed = true;
		this.connectGeneration += 1;
		this.teardownInnerBridge();
		this.stateListeners.clear();
		this.connectionListeners.clear();
		this.streamListeners.clear();
		this.emitConnection('disconnected');
	}

	private teardownInnerBridge(): void {
		for (const unsub of this.innerUnsubs) {
			unsub();
		}
		this.innerUnsubs.length = 0;
		for (const unsub of this.innerTopicUnsubs.values()) {
			unsub();
		}
		this.innerTopicUnsubs.clear();
		const previous = this.wsBridge;
		this.wsBridge = null;
		previous?.dispose();
	}

	private attachInnerTopicForwarder(ws: WsBridge, topic: StreamTopic): void {
		if (this.innerTopicUnsubs.has(topic)) {
			return;
		}
		const unsub = ws.subscribeStream(topic, (frame) => {
			if (this.wsBridge !== ws) {
				return;
			}
			const bucket = this.streamListeners.get(topic);
			if (!bucket) {
				return;
			}
			for (const listener of bucket) {
				listener(frame);
			}
		});
		this.innerTopicUnsubs.set(topic, unsub);
	}

	public async dispatch<T = unknown>(command: ClientCommand): Promise<CommandResult<T>> {
		if (command.type === 'skydive/emergency-stop' && isTauriHost()) {
			try {
				await invokeTauriCommand('trigger_emergency_stop');
			} catch {
				// Fall through to daemon REST emergency-stop as backup.
			}
		}
		if (!this.wsBridge) {
			return { ok: false, error: 'TauriBridge 尚未连接到本地 Daemon。' };
		}
		return this.wsBridge.dispatch<T>(command);
	}

	public async invokeHost<T = unknown>(action: HostNativeAction): Promise<T> {
		switch (action.type) {
			case 'pick-directory':
				return invokeTauriCommand<T>('pick_workspace_dir', {
					defaultPath: action.defaultPath,
				});
			case 'pick-files':
				return invokeTauriCommand<T>('pick_files', {
					defaultPath: action.defaultPath,
					multiple: action.multiple ?? true,
				});
			case 'open-external':
				return invokeTauriCommand<T>('open_external_url', { url: action.url });
			case 'check-os-permissions':
				return invokeTauriCommand<T>('check_permissions');
			case 'open-permission-settings':
				return invokeTauriCommand<T>('open_permission_pane', {
					permission: action.permission,
				});
			case 'set-tray-badge':
				return invokeTauriCommand<T>('set_tray_badge', {
					count: action.count,
					attention: action.attention ?? false,
				});
			default:
				throw new Error(`Unsupported Tauri host action: ${action.type}`);
		}
	}

	private async resolveDaemonInfo(): Promise<DaemonConnectionInfo> {
		if (this.explicitInfo) {
			return this.explicitInfo;
		}
		if (isTauriHost()) {
			return invokeTauriCommand<DaemonConnectionInfo>('get_daemon_info');
		}
		const httpUrl = this.fallbackHttpUrl;
		const parsed = new URL(httpUrl);
		parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
		parsed.pathname = '/ws';
		return { httpUrl, wsUrl: parsed.toString(), token: '' };
	}

	private emitConnection(status: ConnectionStatus, error?: string): void {
		this.status = status;
		for (const listener of this.connectionListeners) {
			listener(status, error);
		}
	}
}
