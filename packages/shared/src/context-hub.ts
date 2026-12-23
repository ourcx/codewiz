import type { SwarmBackend } from './swarm.js';

export type ContextRuleSource = 'user' | 'AGENTS.md' | 'project';

export interface ContextRule {
	id: string;
	source: ContextRuleSource;
	title: string;
	content: string;
	path?: string;
	enabled: boolean;
	updatedAt: number;
}

export type ContextItemKind =
	'file' | 'selection' | 'diff' | 'doc' | 'note' | 'url' | 'board_ref' | 'image';

export type ContextItemFreshness = 'current' | 'changed' | 'unavailable';

export type ContextItemSource = 'vscode' | 'tauri' | 'web' | 'agent';

export interface ContextItem {
	id: string;
	kind: ContextItemKind;
	label: string;
	path?: string;
	lineStart?: number;
	lineEnd?: number;
	language?: string;
	mimeType?: string;
	contentHash?: string;
	blobId?: string;
	inlinePreview?: string;
	truncated?: boolean;
	dirty?: boolean;
	freshness?: ContextItemFreshness;
	source: ContextItemSource;
	pinnedAt: number;
}

export interface SharedMemoryEntry {
	key: string;
	value: string;
	tags: string[];
	updatedBy: string;
	updatedAt: number;
}

export interface ActiveEditorSnapshot {
	path: string;
	language?: string;
	lineStart?: number;
	lineEnd?: number;
	dirty: boolean;
	documentUri?: string;
	documentHash?: string;
	selectionText?: string;
}

export interface ContextEnvironment {
	gitBranch?: string;
	headCommit?: string;
	dirtyFiles: string[];
	activeEditor?: ActiveEditorSnapshot;
}

export interface ContextRuntimeDefaults {
	coordinatorBackend: SwarmBackend;
	defaultModels: Partial<Record<SwarmBackend, string>>;
	enabledToolPacks: string[];
	checkpointEnabled: boolean;
}

export interface UnifiedContextHubState {
	version: number;
	workspaceRoot: string;
	activeWorktrees: Array<{
		member: string;
		path: string;
		branch: string;
	}>;
	globalRules: ContextRule[];
	pinnedItems: ContextItem[];
	sharedMemory: SharedMemoryEntry[];
	environment: ContextEnvironment;
	runtimeDefaults: ContextRuntimeDefaults;
	updatedAt: number;
}

export interface ContextHubPatch {
	expectedVersion?: number;
	upsertRules?: ContextRule[];
	removeRuleIds?: string[];
	upsertItems?: ContextItem[];
	removeItemIds?: string[];
	clearItems?: boolean;
	upsertMemory?: SharedMemoryEntry[];
	removeMemoryKeys?: string[];
	environment?: Partial<ContextEnvironment>;
	runtimeDefaults?: Partial<ContextRuntimeDefaults>;
}

export interface EditorSyncPayload {
	source: ContextItemSource;
	activeEditor?: ActiveEditorSnapshot;
	items?: ContextItem[];
}

export interface ContextUpdatedEvent {
	version: number;
	updatedAt: number;
	changedSections: Array<
		| 'globalRules'
		| 'pinnedItems'
		| 'sharedMemory'
		| 'environment'
		| 'runtimeDefaults'
		| 'activeWorktrees'
	>;
	state: UnifiedContextHubState;
}
