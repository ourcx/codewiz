import type {
	ContextHubPatch,
	ContextUpdatedEvent,
	UnifiedContextHubState,
} from './context-hub.js';
import type {
	BoardPostRequest,
	SwarmAddRequest,
	SwarmBackend,
	SwarmKillRequest,
	SwarmMessage,
	SwarmSnapshot,
	SwarmSwitchModelRequest,
} from './swarm.js';
import type { ToolArtifact, ToolPackHealth } from './tools.js';

export type PlatformKind = 'tauri' | 'web' | 'vscode';

export type ThemeMode = 'dark' | 'light' | 'system' | 'vscode';

export type LayoutMode = 'desktop' | 'sidebar' | 'mobile';

export type WsTopic =
	'chat' | 'swarm' | 'tasks' | 'approvals' | 'context' | 'tools' | 'skydive' | 'system';

export interface WsEventEnvelope<TPayload = unknown> {
	seq: number;
	topic: WsTopic;
	type: string;
	timestamp: number;
	payload: TPayload;
}

export type RemoteScope = 'read' | 'approve' | 'command' | 'skydive';

export interface RemotePairResponse {
	code: string;
	expiresAt: number;
	scopes: RemoteScope[];
	pairUrl?: string;
}

export interface RemoteExchangeRequest {
	code: string;
	deviceName: string;
	platform?: string;
}

export interface RemoteExchangeResponse {
	sessionId: string;
	token: string;
	scopes: RemoteScope[];
	expiresAt?: number;
}

export interface RemoteDeviceSession {
	sessionId: string;
	deviceName: string;
	platform?: string;
	scopes: RemoteScope[];
	createdAt: number;
	lastSeenAt: number;
	revoked?: boolean;
}

export interface DaemonHealthResponse {
	ok: boolean;
	version: string;
	pid: number;
	uptimeMs: number;
	workspaceRoot: string;
	activeSwarmId?: string;
	wsClients: number;
	backends: Partial<
		Record<SwarmBackend, { available: boolean; version?: string; reason?: string }>
	>;
	toolPacks: ToolPackHealth[];
}

export interface AppStateSnapshot {
	seq: number;
	workspaceRoot: string;
	swarm?: SwarmSnapshot;
	contextHub: UnifiedContextHubState;
	tasks: Array<Record<string, unknown>>;
	toolPacks: ToolPackHealth[];
	artifacts: ToolArtifact[];
	remoteDevices: RemoteDeviceSession[];
	updatedAt: number;
}

export type StatePatch =
	| { kind: 'swarm.message'; message: SwarmMessage }
	| { kind: 'swarm.snapshot'; snapshot: SwarmSnapshot }
	| { kind: 'context.updated'; event: ContextUpdatedEvent }
	| { kind: 'tasks.updated'; tasks: Array<Record<string, unknown>> }
	| { kind: 'toolPacks.updated'; toolPacks: ToolPackHealth[] }
	| { kind: 'artifact.added'; artifact: ToolArtifact }
	| { kind: 'remote.devices'; devices: RemoteDeviceSession[] };

export type ClientCommand =
	| { type: 'swarm.add'; payload: SwarmAddRequest }
	| { type: 'swarm.kill'; payload: SwarmKillRequest }
	| { type: 'swarm.model'; payload: SwarmSwitchModelRequest }
	| { type: 'board.post'; payload: BoardPostRequest }
	| { type: 'context.patch'; payload: ContextHubPatch }
	| { type: 'task.cancel'; payload: { taskId: string } }
	| { type: 'task.approval'; payload: { taskId: string; approvalId: string; approved: boolean } }
	| { type: 'task.merge_worktree'; payload: { taskId: string } }
	| { type: 'task.discard_worktree'; payload: { taskId: string } }
	| { type: 'skydive.emergency_stop'; payload?: { sessionId?: string } };

export type WsClientFrame =
	| { type: 'subscribe'; topics: WsTopic[]; lastSeq?: number }
	| { type: 'unsubscribe'; topics: WsTopic[] }
	| { type: 'command'; id: string; command: ClientCommand }
	| { type: 'ping'; ts: number };

export type WsServerFrame =
	| { type: 'snapshot'; snapshot: AppStateSnapshot }
	| { type: 'event'; envelope: WsEventEnvelope }
	| { type: 'ack'; id: string; ok: boolean; data?: unknown; error?: string }
	| { type: 'pong'; ts: number }
	| { type: 'error'; message: string };
