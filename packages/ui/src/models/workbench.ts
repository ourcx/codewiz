import type { AppStateSnapshot } from '../bridge/types.js';

export type AgentBackendId = 'pi' | 'codex' | 'gemini' | 'traex' | 'configured';
export type SwarmMemberRole = 'coordinator' | 'worker' | 'verifier' | 'monitor';
export type SwarmMemberState = 'waiting' | 'working' | 'stopped' | 'killed';
export type WorkspaceIsolationMode = 'inherit' | 'share' | 'branch';
export type ContextFreshnessState = 'current' | 'changed' | 'unavailable';
export type SkydiveMode = 'observe' | 'agent' | 'human' | 'paused';
export type RemoteScope = 'read' | 'approve' | 'command' | 'skydive';

export type ToolResultView =
	| { type: 'text'; text: string }
	| { type: 'json'; json: string }
	| {
			type: 'terminal';
			command: string;
			cwd: string;
			exitCode: number;
			timedOut?: boolean;
			truncated?: boolean;
			output?: string;
	  }
	| {
			type: 'image';
			url: string;
			alt?: string;
			width?: number;
			height?: number;
			mimeType?: string;
	  }
	| {
			type: 'browser_snapshot';
			url: string;
			title?: string;
			ariaTree: string;
			screenshotUrl?: string;
	  }
	| {
			type: 'diff';
			filePath?: string;
			diff: string;
			additions?: number;
			deletions?: number;
	  };

export interface ToolExecutionItem {
	id: string;
	toolName: string;
	category: string;
	status: 'pending_approval' | 'running' | 'done' | 'error' | 'denied';
	argsPreview?: string;
	liveOutput?: string;
	resultView?: ToolResultView;
	createdAt?: number;
}

export interface PendingApprovalItem {
	id: string;
	kind: 'tool' | 'task';
	taskId?: string;
	title: string;
	summary: string;
	commandOrTarget?: string;
	createdAt?: number;
}

export interface SwarmChannelItem {
	channelId: string;
	name: string;
	description?: string;
	unreadCount?: number;
	messageCount?: number;
}

export interface SwarmMemberItem {
	name: string;
	role: SwarmMemberRole;
	backend: AgentBackendId;
	model?: string;
	state: SwarmMemberState;
	workspaceMode?: WorkspaceIsolationMode;
	worktreeBranch?: string;
	stalled?: boolean;
	lastActiveAt?: number;
}

export interface SwarmMessageItem {
	seq: number;
	id: string;
	channelId: string;
	author: string;
	kind: 'brief' | 'post' | 'done' | 'question' | 'blocker' | 'system' | 'stall_nudge';
	text: string;
	mentions: string[];
	refs: number[];
	timestamp: number;
	taskId?: string;
	toolExecution?: ToolExecutionItem;
	approval?: PendingApprovalItem;
	diffPreview?: { filePath?: string; diff: string };
}

export interface TaskSummaryItem {
	taskId: string;
	goal: string;
	backend: AgentBackendId;
	model?: string;
	status: string;
	updatedAt: number;
	changedFilesCount?: number;
	verificationsCount?: number;
	worktreeBranch?: string;
	lastError?: string;
}

export interface ContextRuleItem {
	id: string;
	title: string;
	content: string;
	enabled: boolean;
	scope?: string;
}

export interface ContextEntryItem {
	id: string;
	kind: 'file' | 'selection' | 'note' | 'board_ref' | 'snapshot';
	label: string;
	path?: string;
	lineStart?: number;
	lineEnd?: number;
	preview?: string;
	freshness?: ContextFreshnessState;
	attachedAgents?: string[];
}

export interface SharedMemoryItem {
	key: string;
	value: string;
	updatedAt?: number;
	updatedBy?: string;
}

export interface ContextHubState {
	rules: ContextRuleItem[];
	entries: ContextEntryItem[];
	memory: SharedMemoryItem[];
	environment: Record<string, string>;
}

export interface SkydiveOverlayBox {
	id?: string;
	x: number;
	y: number;
	w: number;
	h: number;
	label?: string;
	tone?: 'accent' | 'success' | 'warning' | 'danger';
}

export interface SkydiveSessionState {
	sessionId?: string;
	active: boolean;
	mode: SkydiveMode;
	fps: number;
	quality: number;
	displayId?: string;
	sourceKind?: 'desktop' | 'browser';
	overlays: SkydiveOverlayBox[];
	cursor?: { x: number; y: number };
}

export interface RemotePairingCode {
	code: string;
	url: string;
	expiresAt: number;
	scopes: RemoteScope[];
}

export interface RemoteDeviceItem {
	deviceId: string;
	label: string;
	scopes: RemoteScope[];
	connected: boolean;
	pairedAt: number;
	lastSeenAt: number;
}

export interface RemoteControlState {
	enabled: boolean;
	endpointUrl?: string;
	pairing?: RemotePairingCode;
	devices: RemoteDeviceItem[];
}

export interface WorkbenchViewState {
	workspaceRoot: string;
	channels: SwarmChannelItem[];
	members: SwarmMemberItem[];
	messages: SwarmMessageItem[];
	tasks: TaskSummaryItem[];
	approvals: PendingApprovalItem[];
	contextHub: ContextHubState;
	skydive: SkydiveSessionState;
	remote: RemoteControlState;
	isStreaming: boolean;
}

const DEFAULT_CHANNELS: SwarmChannelItem[] = [
	{ channelId: 'general', name: 'general', description: '全局协作消息板' },
];

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function asArray<T>(value: unknown): T[] {
	return Array.isArray(value) ? (value as T[]) : [];
}

/**
 * Normalizes a loosely-shaped AppStateSnapshot (from Daemon WS, legacy VS Code webview,
 * or initial cold start) into a safe, strongly-typed WorkbenchViewState.
 */
export function selectWorkbenchState(snapshot: AppStateSnapshot): WorkbenchViewState {
	const swarm = asRecord(snapshot.swarm);
	const contextHub = asRecord(snapshot.contextHub);
	const skydive = asRecord(snapshot.skydive);
	const remote = asRecord(snapshot.remote);
	const tools = asRecord(snapshot.tools);
	const chat = asRecord(snapshot.chat);

	const rawChannels = asArray<SwarmChannelItem>(swarm?.channels);
	const channels = rawChannels.length > 0 ? rawChannels : DEFAULT_CHANNELS;
	const members = asArray<SwarmMemberItem>(swarm?.members);
	const messages = asArray<SwarmMessageItem>(swarm?.messages);
	const tasks = asArray<TaskSummaryItem>(snapshot.tasks);

	const toolApprovals = asArray<Record<string, unknown>>(tools?.pendingApprovals).map(
		(item): PendingApprovalItem => ({
			id: String(item.id ?? ''),
			kind: 'tool',
			title: String(item.toolName ?? '工具审批'),
			summary: String(item.summary ?? ''),
			commandOrTarget: typeof item.argsPreview === 'string' ? item.argsPreview : undefined,
		}),
	);
	const explicitApprovals = asArray<PendingApprovalItem>(swarm?.approvals);
	const approvals = [...explicitApprovals, ...toolApprovals].filter((item) => Boolean(item.id));

	const rules = asArray<ContextRuleItem>(contextHub?.rules);
	const entries = asArray<ContextEntryItem>(contextHub?.entries);
	const memory = asArray<SharedMemoryItem>(contextHub?.memory);
	const environment = (asRecord(contextHub?.environment) ?? {}) as Record<string, string>;

	const modeRaw = skydive?.mode;
	const mode: SkydiveMode =
		modeRaw === 'agent' || modeRaw === 'human' || modeRaw === 'paused' ? modeRaw : 'observe';

	return {
		workspaceRoot: typeof snapshot.workspaceRoot === 'string' ? snapshot.workspaceRoot : '',
		channels,
		members,
		messages,
		tasks,
		approvals,
		contextHub: {
			rules,
			entries,
			memory,
			environment,
		},
		skydive: {
			sessionId: typeof skydive?.sessionId === 'string' ? skydive.sessionId : undefined,
			active: Boolean(skydive?.active),
			mode,
			fps: typeof skydive?.fps === 'number' ? skydive.fps : 5,
			quality: typeof skydive?.quality === 'number' ? skydive.quality : 70,
			displayId: typeof skydive?.displayId === 'string' ? skydive.displayId : undefined,
			sourceKind: skydive?.sourceKind === 'browser' ? 'browser' : 'desktop',
			overlays: asArray<SkydiveOverlayBox>(skydive?.overlays),
			cursor: asRecord(skydive?.cursor) as { x: number; y: number } | undefined,
		},
		remote: {
			enabled: Boolean(remote?.enabled),
			endpointUrl: typeof remote?.endpointUrl === 'string' ? remote.endpointUrl : undefined,
			pairing: asRecord(remote?.pairing) as RemotePairingCode | undefined,
			devices: asArray<RemoteDeviceItem>(remote?.devices),
		},
		isStreaming: Boolean(chat?.isStreaming),
	};
}
