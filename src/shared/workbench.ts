import type { TaskBackend } from './agent-routing.js';
import type { CapabilityInventory } from './agent-capabilities.js';
import type {
	ChatMessageState,
	EditorContextEntry,
	TaskCardState,
	ToolPanelState,
} from './webview.js';

export type WorkbenchTab = 'sessions' | 'activity' | 'artifacts' | 'context' | 'capabilities';

export interface DiscussionContextSnapshot {
	prompt: string;
	round: number;
	phase: 'independent' | 'review' | 'synthesis';
	attachments: Array<{ path: string; lineStart?: number; lineEnd?: number }>;
	notes: Array<{ id: string; text: string }>;
}

export interface WorkItemContextSummary {
	attachments: Array<
		Pick<EditorContextEntry, 'id' | 'fileName' | 'lineStart' | 'lineEnd' | 'dirty'> & {
			sentChars: number;
			truncated: boolean;
		}
	>;
	discussion?: DiscussionContextSnapshot;
}

export type ContextFreshness = 'current' | 'changed' | 'unavailable';

export interface SavedCapability {
	id: string;
	title: string;
	text: string;
	source?: { replyId: string; participant?: string; model?: string };
}

export interface WorkbenchSnapshot {
	tools: ToolPanelState;
	tasks: TaskCardState[];
	editorContexts: EditorContextEntry[];
	discussion?: DiscussionContextSnapshot;
	turnContexts?: Record<string, WorkItemContextSummary>;
	capabilities?: SavedCapability[];
	conversation?: { messages: ChatMessageState[]; activeMessageId?: string };
}

export type WorkbenchHostMessage =
	| { type: 'state'; snapshot: WorkbenchSnapshot }
	| { type: 'select-tab'; tab: WorkbenchTab; followLatest?: boolean }
	| { type: 'capability-saved' }
	| { type: 'context-freshness'; turnId: string; entries: Record<string, ContextFreshness> }
	| {
			type: 'capability-inventory';
			inventory?: CapabilityInventory;
			refreshing: boolean;
			error?: string;
	  }
	| { type: 'error'; message: string };

export type WorkbenchAction =
	| { type: 'ready' }
	| { type: 'refresh-capability-inventory' }
	| { type: 'view-tab'; tab: WorkbenchTab }
	| { type: 'save-capability'; id?: string; replyId?: string; title: string; text: string }
	| { type: 'apply-capability'; id: string }
	| { type: 'resume-work-item'; turnId: string }
	| { type: 'check-work-item-context'; turnId: string }
	| { type: 'open-work-item-context'; turnId: string; attachmentId: string }
	| { type: 'open-task-dispatch'; taskId: string }
	| { type: 'review-task'; taskId: string; backend?: TaskBackend }
	| { type: 'reconcile-task'; taskId: string }
	| { type: 'add-context-files' }
	| { type: 'remove-context'; id: string }
	| { type: 'clear-context' }
	| { type: 'tool-approval'; id: string; approved: boolean }
	| { type: 'task-approval'; taskId: string; approvalId: string; approved: boolean }
	| { type: 'open-file' | 'open-diff'; taskId: string; filePath?: string }
	| { type: 'open-verification'; taskId: string; verificationId: string };
