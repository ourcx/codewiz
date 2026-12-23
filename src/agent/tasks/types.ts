import type { ExecutionPermissionMode } from '../../shared/execution-permissions.js';
import type { TaskBackend } from '../../shared/agent-routing.js';

export type TaskStatus =
	| 'queued'
	| 'registered'
	| 'starting'
	| 'running'
	| 'awaiting_approval'
	| 'cancelling'
	| 'completed'
	| 'failed'
	| 'cancelled'
	| 'pending_reconcile';

export const ACTIVE_WRITE_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
	'registered',
	'starting',
	'running',
	'awaiting_approval',
	'cancelling',
	'pending_reconcile',
]);

export function isActiveWriteTaskStatus(status: TaskStatus): boolean {
	return ACTIVE_WRITE_TASK_STATUSES.has(status);
}

export function isReadOnlyTask(task: Pick<TaskRecord, 'reviewOf' | 'readonly'>): boolean {
	return Boolean(task.reviewOf || task.readonly);
}

export const TASK_CONTEXT_REF_CHARS = 4_000;

export interface TaskContextRef {
	kind: 'file' | 'selection' | 'diff' | 'doc' | 'note';
	label: string;
	path?: string;
	lineStart?: number;
	lineEnd?: number;
	/** 未保存编辑器选区或外部资料快照，避免执行端从磁盘读到不一致内容。 */
	snapshot?: string;
	snapshotTruncated?: boolean;
	source?: string;
	dirtyEditorSnapshot?: boolean;
}

export interface TaskDispatchBrief {
	goal: string;
	constraints: string[];
	acceptance: string[];
	scope: string[];
	contextRefs: TaskContextRef[];
}

export type InstructionDeliveryStatus =
	'accepted' | 'queued_next_turn' | 'unconfirmed' | 'rejected';

export interface TaskInstructionRecord {
	id: string;
	text: string;
	originMessageId?: string;
	createdAt: number;
	deliveryStatus: InstructionDeliveryStatus;
	reason?: string;
}

export interface TaskApprovalRecord {
	id: string;
	backendRequestId: string | number;
	kind: 'command' | 'file_change' | 'permissions' | 'other';
	summary: string;
	target?: string;
	command?: string;
	cwd?: string;
	createdAt: number;
	status: 'pending' | 'approved' | 'denied' | 'expired';
}

export interface TaskVerificationRecord {
	id: string;
	command: string;
	cwd: string;
	startedAt: number;
	completedAt?: number;
	exitCode: number | null;
	status: 'running' | 'passed' | 'failed' | 'interrupted';
	outputExcerpt: string;
	truncated: boolean;
}

export interface TaskBaselineRef {
	backend: 'git' | 'none';
	capturedAt: number;
	headCommit?: string;
	worktreeTree?: string;
	preExistingDirtyFiles: string[];
	warning?: string;
}

export type FileAttribution =
	'task' | 'mixed_with_preexisting' | 'mixed_with_external' | 'unverified';

export interface TaskDiffFileEntry {
	path: string;
	status: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked';
	attribution: FileAttribution;
	touchedByExecutor: boolean;
	preExistingDirty: boolean;
}

export interface TaskArtifacts {
	baseline?: TaskBaselineRef;
	diffRef?: string;
	changedFiles: TaskDiffFileEntry[];
	verifications: TaskVerificationRecord[];
	/** 执行端最后回复的纯文本陈述，不代表已验证。 */
	executorStatement?: string;
	/** 明确标注未核实的陈述或能力限制。 */
	unverifiedNotes: string[];
}

export interface TaskEventRecord {
	seq: number;
	backendEventId?: string;
	type: string;
	timestamp: number;
	summary: string;
}

export interface TaskWorktreeInfo {
	/** 主仓库根路径（合并回写与基线对比的宿主仓库）。 */
	mainWorkspaceRoot: string;
	/** 为当前并发写任务创建的隔离 git worktree 路径。 */
	path: string;
	/** 隔离分支名（如 codewiz/task_xxx）。 */
	branch: string;
	/** 创建 worktree 时的基线 commit。 */
	baseCommit?: string;
	/** 回写/清理状态。 */
	status: 'active' | 'merged' | 'conflict' | 'discarded';
	mergedAt?: number;
	mergeError?: string;
}

export interface TaskRecord {
	permissionMode?: ExecutionPermissionMode;
	taskId: string;
	workspaceRoot: string;
	workspaceKey: string;
	/** 当启用 worktree 隔离时，实际传给执行器的隔离目录。 */
	executionWorkspaceRoot?: string;
	/** 是否要求在隔离 git worktree 中执行写任务。 */
	isolateWorktree?: boolean;
	worktree?: TaskWorktreeInfo;
	conversationId: string;
	originMessageId: string;
	dispatchKey: string;
	backend: TaskBackend;
	model?: string;
	reviewOf?: string;
	/** 只读任务（调研/分析/验收）不占用工作区写锁，允许与写任务并发执行。 */
	readonly?: boolean;
	/** 所属批量/DAG 编排批次 ID。 */
	batchId?: string;
	/** 前置依赖任务 ID 列表；所有依赖完成后才启动执行。 */
	dependsOn?: string[];
	/** 写任务完成后是否自动触发异构模型只读验收。 */
	autoReview?: boolean;
	/** 自动验收指定的执行端；缺省时自动挑选与实现端不同的可用后端。 */
	autoReviewBackend?: TaskBackend;
	/** 自动触发生成的验收任务 ID。 */
	reviewTaskId?: string;
	status: TaskStatus;
	createdAt: number;
	updatedAt: number;
	completedAt?: number;
	brief: TaskDispatchBrief;
	instructions: TaskInstructionRecord[];
	native: {
		threadId?: string;
		turnId?: string;
		attempt: number;
		lastError?: string;
	};
	pendingApprovals: TaskApprovalRecord[];
	events: TaskEventRecord[];
	artifacts: TaskArtifacts;
	/** 由后端事件上报过的触达文件集合，用于区分归属。 */
	touchedFiles: string[];
}

export interface ExecutorAvailability {
	available: boolean;
	version?: string;
	reason?: string;
}

export interface TaskExecutorCallbacks {
	onNativeIds?: (ids: { threadId?: string; turnId?: string }) => void;
	onEvent?: (event: { backendEventId?: string; type: string; summary: string }) => void;
	onAgentMessageDelta?: (delta: string) => void;
	onAgentMessageComplete?: (text: string) => void;
	onDiffUpdated?: (diff: string) => void;
	onFileTouched?: (filePaths: string[]) => void;
	onCommandStarted?: (cmd: { id: string; command: string; cwd: string }) => void;
	onCommandOutputDelta?: (cmd: { id: string; delta: string }) => void;
	onCommandCompleted?: (cmd: {
		id: string;
		command: string;
		cwd: string;
		exitCode: number | null;
		status: 'passed' | 'failed' | 'interrupted';
		output: string;
	}) => void;
	onApprovalRequested?: (approval: {
		backendRequestId: string | number;
		kind: TaskApprovalRecord['kind'];
		summary: string;
		target?: string;
		command?: string;
		cwd?: string;
	}) => void;
	onApprovalResolved?: (backendRequestId: string | number) => void;
	onTurnCompleted?: (result: {
		status: 'completed' | 'failed' | 'cancelled';
		error?: string;
		finalText?: string;
	}) => void;
	onDisconnected?: (reason: string) => void;
}

export interface TaskExecutor {
	readonly id: TaskBackend;
	checkAvailability(): Promise<ExecutorAvailability>;
	startTask(
		task: TaskRecord,
		prompt: string,
		callbacks: TaskExecutorCallbacks,
	): Promise<{ threadId?: string; turnId?: string }>;
	steerTask(
		task: TaskRecord,
		instruction: string,
	): Promise<{ deliveryStatus: InstructionDeliveryStatus; reason?: string }>;
	cancelTask(task: TaskRecord): Promise<void>;
	respondApproval(task: TaskRecord, approval: TaskApprovalRecord, approved: boolean): Promise<void>;
	reconcileTask?(task: TaskRecord): Promise<{ status: TaskStatus; summary?: string }>;
	dispose(): void;
}
