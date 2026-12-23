export type PlatformKind = 'tauri' | 'web' | 'vscode';
export type LayoutMode = 'desktop' | 'sidebar' | 'mobile';

export interface PlatformCapabilities {
	readonly platform: PlatformKind;
	readonly nativeFilePicker: boolean;
	readonly editorSelection: boolean;
	readonly editorDiff: boolean;
	readonly systemTray: boolean;
	readonly osPermissions: boolean;
	readonly remotePairing: boolean;
}

export type ConnectionStatus =
	'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';

export interface WsEventEnvelope<TPayload = unknown> {
	seq: number;
	channel: string;
	type: string;
	ts: number;
	payload: TPayload;
}

export const SKYDIVE_FRAME_MAGIC = 0x5344; // 'SD'
export const SKYDIVE_FRAME_HEADER_BYTES = 16;

export type BinaryFrameKind = 'video' | 'audio' | 'unknown';

export interface BinaryFrameHeader {
	magic: number;
	kind: BinaryFrameKind;
	flags: number;
	seq: number;
	tsMs: number;
}

export type StreamTopic =
	'swarm-events' | 'live-screen' | 'live-audio' | 'terminal' | 'tasks' | 'context' | (string & {});

export type StreamFrame =
	| {
			topic: StreamTopic;
			kind: 'json';
			envelope?: WsEventEnvelope;
			data: unknown;
	  }
	| {
			topic: StreamTopic;
			kind: 'binary';
			header: BinaryFrameHeader | null;
			payload: ArrayBuffer;
			raw: ArrayBuffer;
	  };

export interface StatePatch {
	rev: number;
	kind: 'full' | 'delta';
	section?: string;
	data: Record<string, unknown>;
}

export interface AppStateSnapshot {
	rev: number;
	workspaceRoot?: string;
	activePage?: string;
	chat?: Record<string, unknown>;
	swarm?: Record<string, unknown>;
	tools?: Record<string, unknown>;
	tasks?: unknown[];
	contextHub?: Record<string, unknown>;
	skydive?: Record<string, unknown>;
	checkpoints?: unknown[];
	settings?: Record<string, unknown>;
	[key: string]: unknown;
}

export type ClientCommand =
	| { type: 'state/sync'; sinceSeq?: number }
	| { type: 'chat/send'; payload: Record<string, unknown> }
	| { type: 'chat/stop' }
	| { type: 'chat/conclude' }
	| {
			type: 'swarm/post';
			channelId?: string;
			text: string;
			kind?: string;
			backend?: string;
			permissionMode?: string;
	  }
	| {
			type: 'swarm/spawn';
			name: string;
			brief: string;
			backend?: string;
			model?: string;
			workspace?: 'inherit' | 'share' | 'branch';
			fork?: string;
	  }
	| { type: 'swarm/kill'; name: string }
	| { type: 'swarm/switch-model'; name: string; model?: string; backend?: string }
	| { type: 'swarm/create-channel'; name: string; description?: string }
	| { type: 'tool/approval-response'; requestId: string; approved: boolean }
	| { type: 'task/approval-response'; taskId: string; approvalId: string; approved: boolean }
	| { type: 'task/cancel'; taskId: string }
	| { type: 'task/reconcile'; taskId: string }
	| { type: 'task/review'; taskId: string; backend?: string }
	| { type: 'task/merge-worktree'; taskId: string }
	| { type: 'task/discard-worktree'; taskId: string }
	| { type: 'context/add'; entry: Record<string, unknown> }
	| { type: 'context/remove'; id: string }
	| { type: 'context/clear' }
	| { type: 'context/check-freshness'; turnId?: string }
	| { type: 'checkpoint/rollback'; checkpointId: string }
	| { type: 'skydive/start'; options?: Record<string, unknown> }
	| { type: 'skydive/act'; sessionId: string; action: Record<string, unknown> }
	| {
			type: 'skydive/mode';
			sessionId: string;
			mode: 'observe' | 'agent' | 'human' | 'paused';
	  }
	| { type: 'skydive/stop'; sessionId?: string }
	| { type: 'skydive/emergency-stop' }
	| { type: 'remote/pair'; scopes?: string[] }
	| { type: 'remote/revoke'; deviceId?: string }
	| { type: 'settings/save'; settings: Record<string, unknown> }
	| { type: string; [key: string]: unknown };

export interface CommandResult<T = unknown> {
	ok: boolean;
	data?: T;
	error?: string;
}

export interface OsPermissionStatus {
	screenRecording: 'granted' | 'denied' | 'unknown';
	accessibility: 'granted' | 'denied' | 'unknown';
}

export interface DaemonConnectionInfo {
	httpUrl: string;
	wsUrl: string;
	token: string;
	workspaceRoot?: string;
	port?: number;
}

export type HostNativeAction =
	| { type: 'pick-directory'; defaultPath?: string }
	| { type: 'pick-files'; defaultPath?: string; multiple?: boolean }
	| { type: 'open-external'; url: string }
	| { type: 'check-os-permissions' }
	| { type: 'open-permission-settings'; permission: 'screen-recording' | 'accessibility' }
	| { type: 'set-tray-badge'; count: number; attention?: boolean }
	| { type: 'open-editor-diff'; taskId: string; filePath?: string }
	| { type: 'capture-editor-selection' };

export type StateListener = (state: AppStateSnapshot, patch: StatePatch) => void;
export type ConnectionListener = (status: ConnectionStatus, error?: string) => void;
export type StreamListener = (frame: StreamFrame) => void;

export interface CodeWizBridge {
	readonly capabilities: PlatformCapabilities;
	getConnectionStatus(): ConnectionStatus;
	onConnectionChange(listener: ConnectionListener): () => void;
	connect(): Promise<void>;
	dispose(): void;
	getState(): AppStateSnapshot;
	subscribe(listener: StateListener): () => void;
	dispatch<T = unknown>(command: ClientCommand): Promise<CommandResult<T>>;
	subscribeStream(topic: StreamTopic, listener: StreamListener): () => void;
	sendStream?(topic: StreamTopic, payload: Record<string, unknown> | ArrayBuffer): void;
	invokeHost?<T = unknown>(action: HostNativeAction): Promise<T>;
}

/**
 * Decodes the 16-byte Skydive media plane binary frame header:
 * magic(2B uint16 BE) | kind(1B uint8: 1=video, 2=audio) | flags(1B uint8) | seq(4B uint32 BE) | tsMs(8B float64/uint64 BE)
 */
export function decodeBinaryFrameHeader(buffer: ArrayBuffer): {
	header: BinaryFrameHeader | null;
	payload: ArrayBuffer;
} {
	if (buffer.byteLength < SKYDIVE_FRAME_HEADER_BYTES) {
		return { header: null, payload: buffer };
	}
	const view = new DataView(buffer);
	const magic = view.getUint16(0, false);
	if (magic !== SKYDIVE_FRAME_MAGIC) {
		return { header: null, payload: buffer };
	}
	const rawKind = view.getUint8(2);
	const kind: BinaryFrameKind = rawKind === 1 ? 'video' : rawKind === 2 ? 'audio' : 'unknown';
	const flags = view.getUint8(3);
	const seq = view.getUint32(4, false);
	const tsHigh = view.getUint32(8, false);
	const tsLow = view.getUint32(12, false);
	const tsMs = tsHigh * 0x1_0000_0000 + tsLow;

	return {
		header: { magic, kind, flags, seq, tsMs },
		payload: buffer.slice(SKYDIVE_FRAME_HEADER_BYTES),
	};
}
