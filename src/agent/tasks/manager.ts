import {
	isExecutionPermissionMode,
	type ExecutionPermissionMode,
} from '../../shared/execution-permissions.js';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import {
	buildVerificationNotes,
	captureTaskBaseline,
	collectTaskDiff,
	sliceDiffForRead,
} from './evidence.js';
import { createTaskWorktree, discardTaskWorktree, mergeTaskWorktree } from './worktree.js';
import { TASK_BACKEND_LABEL, type TaskBackend } from '../../shared/agent-routing.js';
import { TaskStore } from './store.js';
import {
	isActiveWriteTaskStatus,
	isReadOnlyTask,
	TASK_CONTEXT_REF_CHARS,
	type ExecutorAvailability,
	type InstructionDeliveryStatus,
	type TaskDispatchBrief,
	type TaskExecutor,
	type TaskInstructionRecord,
	type TaskRecord,
	type TaskStatus,
	type TaskVerificationRecord,
} from './types.js';

const MAX_EVENTS_PER_TASK = 200;
const MAX_VERIFICATION_OUTPUT_CHARS = 16_000;

export interface StartTaskInput {
	permissionMode?: ExecutionPermissionMode;
	model?: string;
	backend?: TaskBackend;
	workspaceRoot: string;
	conversationId: string;
	originMessageId: string;
	dispatchKey: string;
	brief: TaskDispatchBrief;
	reviewOf?: string;
	readonly?: boolean;
	isolateWorktree?: boolean;
	batchId?: string;
	dependsOn?: string[];
	autoReview?: boolean;
	autoReviewBackend?: TaskBackend;
	continueFromTaskId?: string;
}

export interface StartTaskResult {
	task: TaskRecord;
	deduplicated: boolean;
}

export interface StartBatchTaskSpec {
	key: string;
	backend?: TaskBackend;
	model?: string;
	permissionMode?: ExecutionPermissionMode;
	readonly?: boolean;
	isolateWorktree?: boolean;
	dependsOnKeys?: string[];
	autoReview?: boolean;
	autoReviewBackend?: TaskBackend;
	brief: TaskDispatchBrief;
}

export interface StartBatchInput {
	workspaceRoot: string;
	conversationId: string;
	originMessageId: string;
	batchKey: string;
	tasks: StartBatchTaskSpec[];
	/** 当批量中存在多个可写任务时默认自动开启 worktree 隔离，避免互相踩文件。 */
	isolateParallelWrites?: boolean;
}

export interface StartBatchResult {
	batchId: string;
	tasks: TaskRecord[];
	keyToTaskId: Record<string, string>;
}

export type BatchTaskTrafficLight = 'green' | 'yellow' | 'red' | 'pending';

export interface BatchSummaryItem {
	taskId: string;
	backend: TaskBackend;
	goal: string;
	status: TaskStatus;
	readonly: boolean;
	light: BatchTaskTrafficLight;
	changedFilesCount: number;
	verificationsPassed: number;
	verificationsFailed: number;
	reviewTaskId?: string;
	reviewStatus?: TaskStatus;
	worktreeStatus?: TaskRecord['worktree'] extends infer W
		? W extends { status: infer S }
			? S
			: never
		: never;
	worktreeBranch?: string;
}

export interface BatchSummary {
	batchId: string;
	total: number;
	green: number;
	yellow: number;
	red: number;
	pending: number;
	items: BatchSummaryItem[];
}

export interface TaskManagerOptions {
	executor: TaskExecutor;
	additionalExecutors?: TaskExecutor[];
	storageDir?: string;
	onChange?: () => void;
	onTrack?: (name: string, props: Record<string, unknown>) => void;
}

export async function normalizeWorkspaceKey(workspaceRoot: string): Promise<string> {
	const resolved = path.resolve(workspaceRoot);
	try {
		return await fs.realpath(resolved);
	} catch {
		return resolved;
	}
}

export function formatDispatchPrompt(
	brief: TaskDispatchBrief,
	workspaceRoot: string,
	review = false,
): string {
	const sections: string[] = [`# 任务目标\n${brief.goal.trim()}`, `# 目标工作区\n${workspaceRoot}`];

	if (brief.scope.length > 0) {
		sections.push(`# 修改范围\n${brief.scope.map((item) => `- ${item}`).join('\n')}`);
	}

	if (brief.constraints.length > 0) {
		sections.push(`# 约束条件\n${brief.constraints.map((item) => `- ${item}`).join('\n')}`);
	}

	if (brief.acceptance.length > 0) {
		sections.push(`# 验收标准\n${brief.acceptance.map((item) => `- ${item}`).join('\n')}`);
	}

	if (brief.contextRefs.length > 0) {
		const refLines = brief.contextRefs.map((ref) => {
			const loc = ref.path
				? `${ref.path}${ref.lineStart ? `:${ref.lineStart}${ref.lineEnd ? `-${ref.lineEnd}` : ''}` : ''}`
				: '';
			const dirtyTag = ref.dirtyEditorSnapshot ? ' [未保存编辑器快照，与磁盘可能不同]' : '';
			const header = `- [${ref.kind}] ${ref.label}${loc ? ` (${loc})` : ''}${dirtyTag}`;
			if (ref.snapshot) {
				const snapshotLimit = review && ref.kind === 'diff' ? 30_000 : TASK_CONTEXT_REF_CHARS;
				const clipped =
					ref.snapshot.slice(0, snapshotLimit) +
					(ref.snapshotTruncated || ref.snapshot.length > snapshotLimit ? '\n... [truncated]' : '');
				return `${header}\n\`\`\`\n${clipped}\n\`\`\``;
			}
			return header;
		});
		sections.push(`# 参考上下文\n${refLines.join('\n')}`);
	}

	sections.push(
		review
			? '# 执行要求\n- 在新的只读会话核对验收条件和实际证据。逐项列出结论和来源。'
			: '# 执行要求\n- 直接在目标工作区完成实现，并在可能时运行对应测试/构建命令验证。\n- 最终回复请简明说明改动位置、验证命令及结果；未运行测试时请明确说明。',
	);

	return sections.join('\n\n');
}

export class TaskManager {
	private readonly executors: Map<TaskBackend, TaskExecutor>;
	private readonly defaultBackend: TaskBackend;
	private readonly store?: TaskStore;
	private readonly onChange?: () => void;
	private readonly onTrack?: (name: string, props: Record<string, unknown>) => void;
	private readonly tasks = new Map<string, TaskRecord>();
	private readonly diffCache = new Map<string, string>();
	private readonly executorDiffCache = new Map<string, string>();
	private readonly seenBackendEventIds = new Map<string, Set<string>>();
	private initialization?: Promise<void>;
	private registrationQueue: Promise<unknown> = Promise.resolve();
	private readonly launching = new Set<string>();
	private readonly finalizing = new Set<string>();

	public constructor(options: TaskManagerOptions) {
		this.defaultBackend = options.executor.id;
		this.executors = new Map(
			[options.executor, ...(options.additionalExecutors ?? [])].map((executor) => [
				executor.id,
				executor,
			]),
		);
		this.store = options.storageDir ? new TaskStore(options.storageDir) : undefined;
		this.onChange = options.onChange;
		this.onTrack = options.onTrack;
	}

	public init(): Promise<void> {
		return (this.initialization ??= this.loadTasks());
	}

	private async loadTasks(): Promise<void> {
		if (!this.store) {
			return;
		}
		const loaded = await this.store.loadAll();
		let mutated = false;
		for (const task of loaded) {
			if (
				task.status === 'registered' ||
				task.status === 'starting' ||
				task.status === 'running' ||
				task.status === 'awaiting_approval' ||
				task.status === 'cancelling'
			) {
				task.status = 'pending_reconcile';
				task.updatedAt = Date.now();
				for (const approval of task.pendingApprovals) {
					if (approval.status === 'pending') {
						approval.status = 'expired';
					}
				}
				this.pushEvent(task, 'host.restarted', '宿主重启，任务状态待核对；确认前不会自动重试。');
				mutated = true;
			}
			this.tasks.set(task.taskId, task);
		}
		if (mutated) {
			await this.persist();
		}
	}

	public async checkExecutorAvailability(): Promise<ExecutorAvailability> {
		return this.getExecutor(this.defaultBackend).checkAvailability();
	}

	private getExecutor(backend: TaskBackend): TaskExecutor {
		const executor = this.executors.get(backend);
		if (!executor) {
			throw new Error(`当前任务宿主未配置 ${TASK_BACKEND_LABEL[backend]} 执行器。`);
		}
		return executor;
	}

	public listTasks(): TaskRecord[] {
		return [...this.tasks.values()].sort((a, b) => b.createdAt - a.createdAt);
	}

	public getTask(taskId: string): TaskRecord | undefined {
		return this.tasks.get(taskId);
	}

	public async getActiveWriteTaskForWorkspace(
		workspaceRoot: string,
	): Promise<TaskRecord | undefined> {
		await this.init();
		const workspaceKey = await normalizeWorkspaceKey(workspaceRoot);
		for (const task of this.tasks.values()) {
			if (
				task.workspaceKey === workspaceKey &&
				!isReadOnlyTask(task) &&
				!task.isolateWorktree &&
				!task.worktree?.path &&
				isActiveWriteTaskStatus(task.status)
			) {
				return task;
			}
		}
		return undefined;
	}

	public hasActiveWriteTaskSync(workspaceRoot?: string): TaskRecord | undefined {
		const resolved = workspaceRoot ? path.resolve(workspaceRoot) : undefined;
		for (const task of this.tasks.values()) {
			if (
				isReadOnlyTask(task) ||
				task.isolateWorktree ||
				task.worktree?.path ||
				!isActiveWriteTaskStatus(task.status)
			) {
				continue;
			}
			if (!resolved || task.workspaceRoot === resolved || task.workspaceKey === resolved) {
				return task;
			}
		}
		return undefined;
	}

	public async startReview(taskId: string, backend?: TaskBackend): Promise<StartTaskResult> {
		await this.init();
		const source = this.tasks.get(taskId);
		if (!source || source.status !== 'completed' || source.reviewOf) {
			throw new Error('请选择一个已完成的实现任务进行独立验收。');
		}
		const diff = await this.readTaskDiff(taskId, undefined, 0, 30_000);
		return this.startTask({
			workspaceRoot: source.workspaceRoot,
			conversationId: source.conversationId,
			originMessageId: source.originMessageId,
			dispatchKey:
				backend && backend !== this.defaultBackend
					? `review:${taskId}:${backend}`
					: `review:${taskId}`,
			backend,
			reviewOf: taskId,
			brief: {
				goal: `独立验收任务 ${taskId}：${source.brief.goal}`,
				constraints: [
					...source.brief.constraints,
					'只读验收。区分已确认通过、需要修订和缺少证据。',
				],
				acceptance: source.brief.acceptance,
				scope: source.brief.scope,
				contextRefs: [
					{
						kind: 'note',
						label: '实际变更与验证证据',
						snapshot: JSON.stringify({
							changedFiles: diff.changedFiles,
							verifications: source.artifacts.verifications.map(
								({ command, exitCode, status }) => ({ command, exitCode, status }),
							),
							unverified: [
								...diff.unverifiedNotes,
								...(diff.truncated ? ['只包含前 30,000 字符差异，缺失部分需标记未验证。'] : []),
							],
						}),
					},
					{ kind: 'diff', label: '任务差异预览', snapshot: diff.diff },
					...source.brief.contextRefs,
				],
			},
		});
	}

	public startTask(input: StartTaskInput): Promise<StartTaskResult> {
		const registration = this.registrationQueue.then(() => this.registerTask(input));
		this.registrationQueue = registration.catch(() => undefined);
		return registration;
	}

	private async registerTask(input: StartTaskInput): Promise<StartTaskResult> {
		await this.init();
		const workspaceRoot = path.resolve(input.workspaceRoot);
		const workspaceKey = await normalizeWorkspaceKey(workspaceRoot);

		// 1. 幂等检查：相同 (workspaceKey, dispatchKey) 直接返回已有任务，避免重复派工。
		for (const existing of this.tasks.values()) {
			if (existing.workspaceKey === workspaceKey && existing.dispatchKey === input.dispatchKey) {
				return { task: existing, deduplicated: true };
			}
		}

		// 2. 工作区写入占用检查：只读任务（review/readonly）或隔离 worktree 写任务不阻塞主工作区写锁。
		const readonly = Boolean(input.reviewOf || input.readonly);
		if (!readonly && !input.isolateWorktree) {
			const activeTask = await this.getActiveWriteTaskForWorkspace(workspaceRoot);
			if (activeTask) {
				throw new Error(
					`当前工作区已有活跃任务 (${activeTask.taskId}，状态：${activeTask.status})，请等待其结束、取消或核对后再派发新写任务。`,
				);
			}
		}

		// 3. 后端可用性检查
		const backend = input.backend ?? this.defaultBackend;
		const availability = await this.getExecutor(backend).checkAvailability();
		if (!availability.available) {
			throw new Error(
				`${TASK_BACKEND_LABEL[backend]} 执行端不可用：${availability.reason ?? '请检查执行端配置和登录状态。'}`,
			);
		}

		const prior = input.continueFromTaskId ? this.tasks.get(input.continueFromTaskId) : undefined;
		if (input.continueFromTaskId && prior?.workspaceKey !== workspaceKey) {
			throw new Error('找不到同一工作区内可用于上下文交接的任务。');
		}

		const dependsOn = input.dependsOn?.length ? [...new Set(input.dependsOn)] : undefined;
		const hasPendingDeps = Boolean(
			dependsOn?.some((depId) => {
				const dep = this.tasks.get(depId);
				return !dep || dep.status !== 'completed';
			}),
		);
		const hasFailedDeps = Boolean(
			dependsOn?.some((depId) => {
				const dep = this.tasks.get(depId);
				return dep && (dep.status === 'failed' || dep.status === 'cancelled');
			}),
		);

		const now = Date.now();
		const taskId = `task_${crypto.randomUUID().slice(0, 8)}`;
		const task: TaskRecord = {
			permissionMode: isExecutionPermissionMode(input.permissionMode)
				? input.permissionMode
				: undefined,
			taskId,
			workspaceRoot,
			workspaceKey,
			isolateWorktree: !readonly && input.isolateWorktree ? true : undefined,
			conversationId: input.conversationId,
			originMessageId: input.originMessageId,
			dispatchKey: input.dispatchKey,
			backend,
			model: input.model?.trim() || undefined,
			reviewOf: input.reviewOf,
			readonly: readonly || undefined,
			batchId: input.batchId?.trim() || undefined,
			dependsOn,
			autoReview: input.autoReview || undefined,
			autoReviewBackend: input.autoReviewBackend,
			status: hasFailedDeps ? 'cancelled' : hasPendingDeps ? 'queued' : 'registered',
			createdAt: now,
			updatedAt: now,
			brief: {
				goal: input.brief.goal.trim(),
				constraints: [
					...new Set(
						[...(prior?.brief.constraints ?? []), ...input.brief.constraints].filter(Boolean),
					),
				],
				acceptance: input.brief.acceptance.filter(Boolean),
				scope: input.brief.scope.filter(Boolean),
				contextRefs: [
					...(input.brief.contextRefs ?? []),
					...(prior
						? [
								{
									kind: 'note' as const,
									label: `前序任务 ${prior.taskId}`,
									snapshot: JSON.stringify({
										goal: prior.brief.goal,
										acceptance: prior.brief.acceptance,
										changedFiles: prior.artifacts.changedFiles.map((file) => file.path),
										unverifiedNotes: prior.artifacts.unverifiedNotes,
									}),
								},
							]
						: []),
				],
			},
			instructions: [],
			native: {
				attempt: 1,
			},
			pendingApprovals: [],
			events: [],
			artifacts: {
				changedFiles: [],
				verifications: [],
				unverifiedNotes: [],
			},
			touchedFiles: [],
		};

		this.tasks.set(taskId, task);
		this.pushEvent(
			task,
			task.status === 'queued' ? 'task.queued' : 'task.registered',
			task.status === 'queued'
				? `已入队等待前置依赖 (${dependsOn?.join(', ')})：${task.brief.goal}`
				: `已登记任务：${task.brief.goal}`,
		);
		if (hasFailedDeps) {
			task.completedAt = Date.now();
			task.native.lastError = '前置依赖任务未成功完成，已自动取消。';
			this.pushEvent(task, 'task.cancelled', task.native.lastError);
		}
		try {
			await this.persist(true);
		} catch (error) {
			this.tasks.delete(taskId);
			throw error;
		}
		this.notifyChanged();

		this.onTrack?.('task.dispatch', {
			taskId,
			backend: task.backend,
			readonly: Boolean(task.readonly),
			isolateWorktree: Boolean(task.isolateWorktree),
			batchId: task.batchId,
			dependsOnCount: task.dependsOn?.length ?? 0,
			constraintsCount: task.brief.constraints.length,
			acceptanceCount: task.brief.acceptance.length,
			contextRefsCount: task.brief.contextRefs.length,
		});

		// 4. 若无未完成依赖，采集基线并异步启动执行；否则保持 queued 等上游完成后由 DAG 推进。
		if (task.status === 'registered') {
			this.launching.add(task.taskId);
			void this.launchTask(task).finally(() => this.launching.delete(task.taskId));
		}
		return { task, deduplicated: false };
	}

	private async launchTask(task: TaskRecord): Promise<void> {
		const startedAt = Date.now();
		try {
			if (this.isCancelling(task)) {
				await this.finalizeTask(task, 'cancelled');
				return;
			}
			task.status = 'starting';
			task.updatedAt = Date.now();
			if (task.isolateWorktree && !isReadOnlyTask(task) && !task.worktree) {
				this.pushEvent(task, 'task.worktree.creating', '正在创建隔离 Git Worktree...');
				this.notifyChanged();
				const wt = await createTaskWorktree(task.workspaceRoot, task.taskId);
				task.worktree = wt;
				task.executionWorkspaceRoot = wt.path;
				this.pushEvent(task, 'task.worktree.created', `已创建隔离分支 ${wt.branch} (${wt.path})`);
				await this.persist();
				this.notifyChanged();
			}
			const execRoot = task.executionWorkspaceRoot ?? task.workspaceRoot;
			this.pushEvent(task, 'task.baseline.capturing', '正在采集工作区基线快照...');
			this.notifyChanged();

			const baseline = await captureTaskBaseline(execRoot);
			task.artifacts.baseline = baseline;
			if (baseline.warning) {
				task.artifacts.unverifiedNotes.push(baseline.warning);
			}
			this.pushEvent(
				task,
				'task.baseline.captured',
				baseline.backend === 'git'
					? `基线已采集（Git ${baseline.headCommit?.slice(0, 7) ?? 'no-head'}，原有未提交文件 ${baseline.preExistingDirtyFiles.length} 个）`
					: '基线降级为无 Git 模式',
			);
			await this.persist();
			this.notifyChanged();

			if (this.isCancelling(task)) {
				await this.finalizeTask(task, 'cancelled');
				return;
			}

			const prompt = formatDispatchPrompt(task.brief, execRoot, isReadOnlyTask(task));
			const nativeIds = await this.getExecutor(task.backend).startTask(task, prompt, {
				onNativeIds: (ids) => {
					if (ids.threadId) {
						task.native.threadId = ids.threadId;
					}
					if (ids.turnId) {
						task.native.turnId = ids.turnId;
					}
					if (task.status === 'starting' && ids.turnId) {
						task.status = 'running';
					}
					task.updatedAt = Date.now();
					void this.persist();
					this.notifyChanged();
				},
				onEvent: (event) => {
					if (event.backendEventId && this.isDuplicateEvent(task.taskId, event.backendEventId)) {
						return;
					}
					this.pushEvent(task, event.type, event.summary, event.backendEventId);
					this.notifyChanged();
				},
				onAgentMessageComplete: (text) => {
					if (text.trim()) {
						task.artifacts.executorStatement = text.trim();
						task.updatedAt = Date.now();
						this.notifyChanged();
					}
				},
				onDiffUpdated: (diff) => {
					this.executorDiffCache.set(task.taskId, diff);
					task.updatedAt = Date.now();
					this.notifyChanged();
				},
				onFileTouched: (filePaths) => {
					let added = false;
					for (const filePath of filePaths) {
						if (filePath && !task.touchedFiles.includes(filePath)) {
							task.touchedFiles.push(filePath);
							added = true;
						}
					}
					if (added) {
						task.updatedAt = Date.now();
						this.notifyChanged();
					}
				},
				onCommandStarted: (cmd) => {
					const existing = task.artifacts.verifications.find((item) => item.id === cmd.id);
					if (!existing) {
						task.artifacts.verifications.push({
							id: cmd.id,
							command: cmd.command,
							cwd: cmd.cwd,
							startedAt: Date.now(),
							exitCode: null,
							status: 'running',
							outputExcerpt: '',
							truncated: false,
						});
					}
					this.pushEvent(task, 'command.started', `执行命令：${cmd.command}`);
					this.notifyChanged();
				},
				onCommandOutputDelta: ({ id, delta }) => {
					const record = task.artifacts.verifications.find((item) => item.id === id);
					if (!record || !delta) {
						return;
					}
					const next = record.outputExcerpt + delta;
					if (next.length > MAX_VERIFICATION_OUTPUT_CHARS) {
						record.outputExcerpt = next.slice(-MAX_VERIFICATION_OUTPUT_CHARS);
						record.truncated = true;
					} else {
						record.outputExcerpt = next;
					}
					task.updatedAt = Date.now();
				},
				onCommandCompleted: (cmd) => {
					let record = task.artifacts.verifications.find((item) => item.id === cmd.id);
					if (!record) {
						record = {
							id: cmd.id,
							command: cmd.command,
							cwd: cmd.cwd,
							startedAt: Date.now(),
							exitCode: cmd.exitCode,
							status: cmd.status,
							outputExcerpt: '',
							truncated: false,
						};
						task.artifacts.verifications.push(record);
					}
					record.completedAt = Date.now();
					record.exitCode = cmd.exitCode;
					record.status = cmd.status;
					const finalOutput = cmd.output || record.outputExcerpt;
					if (finalOutput.length > MAX_VERIFICATION_OUTPUT_CHARS) {
						record.outputExcerpt = finalOutput.slice(-MAX_VERIFICATION_OUTPUT_CHARS);
						record.truncated = true;
					} else {
						record.outputExcerpt = finalOutput;
					}
					this.pushEvent(
						task,
						'command.completed',
						`命令结束 (exit=${cmd.exitCode ?? 'null'}): ${cmd.command}`,
					);
					void this.persist();
					this.notifyChanged();
				},
				onApprovalRequested: (approval) => {
					const id = `appr_${crypto.randomUUID().slice(0, 8)}`;
					task.pendingApprovals.push({
						id,
						backendRequestId: approval.backendRequestId,
						kind: approval.kind,
						summary: approval.summary,
						target: approval.target,
						command: approval.command,
						cwd: approval.cwd,
						createdAt: Date.now(),
						status: 'pending',
					});
					if (!this.isCancelling(task)) {
						task.status = 'awaiting_approval';
					}
					this.pushEvent(task, 'approval.requested', `待审批：${approval.summary}`);
					void this.persist();
					this.notifyChanged();
				},
				onApprovalResolved: (backendRequestId) => {
					for (const item of task.pendingApprovals) {
						if (
							String(item.backendRequestId) === String(backendRequestId) &&
							item.status === 'pending'
						) {
							item.status = 'approved';
						}
					}
					if (
						task.status === 'awaiting_approval' &&
						!task.pendingApprovals.some((item) => item.status === 'pending')
					) {
						task.status = 'running';
					}
					task.updatedAt = Date.now();
					void this.persist();
					this.notifyChanged();
				},
				onTurnCompleted: (result) => {
					void this.finalizeTask(task, result.status, result.finalText, result.error);
				},
				onDisconnected: (reason) => {
					if (!isActiveWriteTaskStatus(task.status)) {
						return;
					}
					task.status = 'pending_reconcile';
					task.native.lastError = reason;
					for (const item of task.pendingApprovals) {
						if (item.status === 'pending') {
							item.status = 'expired';
						}
					}
					this.pushEvent(task, 'executor.disconnected', `后端连接断开，转为待核对：${reason}`);
					this.onTrack?.('task.disconnected', { taskId: task.taskId, reason });
					void this.persist();
					this.notifyChanged();
				},
			});

			this.launching.delete(task.taskId);
			if (nativeIds.threadId) {
				task.native.threadId = nativeIds.threadId;
			}
			if (nativeIds.turnId) {
				task.native.turnId = nativeIds.turnId;
			}
			if (this.isCancelling(task)) {
				await this.interruptTask(task);
				return;
			}
			if (task.status === 'starting') {
				task.status = 'running';
			}
			task.updatedAt = Date.now();
			this.pushEvent(task, 'task.started', `${TASK_BACKEND_LABEL[task.backend]} 已启动`);
			this.onTrack?.('task.started', {
				taskId: task.taskId,
				startupMs: Date.now() - startedAt,
			});
			await this.persist();
			this.notifyChanged();
			if (task.status === 'running' || task.status === 'awaiting_approval') {
				await this.deliverQueuedInstructions(task);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			// 若已发出请求但未确认后端状态，按设计转 pending_reconcile；否则标记失败。
			task.status = task.native.threadId ? 'pending_reconcile' : 'failed';
			task.native.lastError = message;
			task.updatedAt = Date.now();
			this.pushEvent(task, 'task.start_failed', `启动失败：${message}`);
			this.onTrack?.('task.error', {
				taskId: task.taskId,
				stage: 'start',
				message,
			});
			await this.persist();
			this.notifyChanged();
		}
	}

	private async deliverQueuedInstructions(task: TaskRecord): Promise<void> {
		for (const instruction of task.instructions) {
			if (task.status !== 'running' && task.status !== 'awaiting_approval') {
				break;
			}
			if (instruction.deliveryStatus !== 'queued_next_turn') {
				continue;
			}
			try {
				const delivery = await this.getExecutor(task.backend).steerTask(task, instruction.text);
				instruction.deliveryStatus = delivery.deliveryStatus;
				instruction.reason = delivery.reason;
			} catch (error) {
				instruction.deliveryStatus = 'unconfirmed';
				instruction.reason = error instanceof Error ? error.message : String(error);
			}
			this.pushEvent(
				task,
				'task.instruction_delivery',
				`补充指令投递状态：${instruction.deliveryStatus}`,
			);
		}
		await this.persist();
		this.notifyChanged();
	}

	private async finalizeTask(
		task: TaskRecord,
		finalStatus: 'completed' | 'failed' | 'cancelled',
		finalText?: string,
		errorMessage?: string,
	): Promise<void> {
		if (!isActiveWriteTaskStatus(task.status) || this.finalizing.has(task.taskId)) {
			return;
		}
		this.finalizing.add(task.taskId);
		try {
			await this.recordTaskCompletion(task, finalStatus, finalText, errorMessage);
		} finally {
			this.finalizing.delete(task.taskId);
		}
	}

	private async recordTaskCompletion(
		task: TaskRecord,
		finalStatus: 'completed' | 'failed' | 'cancelled',
		finalText?: string,
		errorMessage?: string,
	): Promise<void> {
		if (finalText?.trim()) {
			task.artifacts.executorStatement = finalText.trim();
		}
		if (errorMessage) {
			task.native.lastError = errorMessage;
		}
		for (const item of task.pendingApprovals) {
			if (item.status === 'pending') {
				item.status = 'expired';
			}
		}

		const collected = await collectTaskDiff({
			workspaceRoot: task.executionWorkspaceRoot ?? task.workspaceRoot,
			baseline: task.artifacts.baseline,
			touchedFiles: task.touchedFiles,
			executorDiff: this.executorDiffCache.get(task.taskId),
		});

		task.artifacts.changedFiles = collected.changedFiles;
		this.diffCache.set(task.taskId, collected.diffText);
		if (this.store && collected.diffText) {
			try {
				task.artifacts.diffRef = await this.store.saveDiff(task.taskId, collected.diffText);
			} catch {
				collected.unverifiedNotes.push('差异保存失败，当前进程仍可读取，重启后可能丢失。');
			}
		} else if (collected.diffText) {
			task.artifacts.diffRef = `memory://${task.taskId}.diff`;
		}

		const verificationNotes = buildVerificationNotes(
			task.artifacts.verifications,
			task.artifacts.executorStatement,
		);
		task.artifacts.unverifiedNotes = Array.from(
			new Set([...collected.unverifiedNotes, ...verificationNotes]),
		);

		task.status = finalStatus;
		task.completedAt = Date.now();
		task.updatedAt = task.completedAt;
		this.pushEvent(
			task,
			`task.${finalStatus}`,
			`任务结束（${finalStatus}），变更文件 ${collected.changedFiles.length} 个，验证命令 ${task.artifacts.verifications.length} 条。`,
		);

		this.onTrack?.('task.finished', {
			taskId: task.taskId,
			status: finalStatus,
			durationMs: task.completedAt - task.createdAt,
			changedFilesCount: collected.changedFiles.length,
			verificationsCount: task.artifacts.verifications.length,
		});

		await this.persist();
		this.notifyChanged();

		// 5. 自动触发异构模型只读验收（若启用）。
		if (finalStatus === 'completed' && task.autoReview && !task.reviewOf && !task.reviewTaskId) {
			void this.triggerAutoCrossReview(task);
		}
		// 6. 推进 DAG 下游依赖任务。
		await this.advanceDependentTasks(task.taskId, finalStatus);
	}

	public async appendInstruction(
		taskId: string,
		text: string,
		originMessageId?: string,
	): Promise<TaskInstructionRecord> {
		const task = this.tasks.get(taskId);
		if (!task) {
			throw new Error(`找不到任务 ${taskId}`);
		}
		const trimmed = text.trim();
		if (!trimmed) {
			throw new Error('补充指令不能为空。');
		}

		let deliveryStatus: InstructionDeliveryStatus = 'unconfirmed';
		let reason: string | undefined;

		if (task.status === 'running' || task.status === 'awaiting_approval') {
			try {
				const steered = await this.getExecutor(task.backend).steerTask(task, trimmed);
				deliveryStatus = steered.deliveryStatus;
				reason = steered.reason;
			} catch (error) {
				deliveryStatus = 'unconfirmed';
				reason = error instanceof Error ? error.message : String(error);
			}
		} else if (task.status === 'starting' || task.status === 'registered') {
			deliveryStatus = 'queued_next_turn';
			reason = '正在等待启动确认，将尝试投递到本次执行轮次。';
		} else {
			deliveryStatus = 'rejected';
			reason = `任务当前状态为 ${task.status}，无法直接追加到当前执行轮次，请发起新任务或续接。`;
		}

		const record: TaskInstructionRecord = {
			id: `inst_${crypto.randomUUID().slice(0, 8)}`,
			text: trimmed,
			originMessageId,
			createdAt: Date.now(),
			deliveryStatus,
			reason,
		};
		task.instructions.push(record);
		task.updatedAt = Date.now();
		this.pushEvent(
			task,
			'task.instruction',
			`补充指令（${deliveryStatus}）：${trimmed.slice(0, 80)}`,
		);
		this.onTrack?.('task.instruction', { taskId, deliveryStatus });
		await this.persist();
		this.notifyChanged();
		return record;
	}

	public async respondApproval(
		taskId: string,
		approvalId: string,
		approved: boolean,
	): Promise<void> {
		const task = this.tasks.get(taskId);
		if (!task) {
			throw new Error(`找不到任务 ${taskId}`);
		}
		const approval = task.pendingApprovals.find((item) => item.id === approvalId);
		if (!approval || approval.status !== 'pending') {
			throw new Error('该审批请求已失效或已处理。');
		}
		await this.getExecutor(task.backend).respondApproval(task, approval, approved);
		approval.status = approved ? 'approved' : 'denied';
		if (
			task.status === 'awaiting_approval' &&
			!task.pendingApprovals.some((item) => item.status === 'pending')
		) {
			task.status = 'running';
		}
		task.updatedAt = Date.now();
		this.pushEvent(
			task,
			approved ? 'approval.approved' : 'approval.denied',
			`${approved ? '已批准' : '已拒绝'}：${approval.summary}`,
		);
		this.onTrack?.('task.approval', { taskId, approved, kind: approval.kind });
		await this.persist();
		this.notifyChanged();
	}

	public async cancelTask(taskId: string): Promise<void> {
		const task = this.tasks.get(taskId);
		if (!task) {
			throw new Error(`找不到任务 ${taskId}`);
		}
		if (task.status === 'queued') {
			task.status = 'cancelled';
			task.completedAt = Date.now();
			task.updatedAt = task.completedAt;
			this.pushEvent(task, 'task.cancelled', '已取消排队中的任务');
			await this.persist();
			this.notifyChanged();
			await this.advanceDependentTasks(task.taskId, 'cancelled');
			return;
		}
		if (!isActiveWriteTaskStatus(task.status)) {
			return;
		}
		if (task.status === 'pending_reconcile') {
			await this.reconcileTask(taskId);
			return;
		}

		task.status = 'cancelling';
		task.updatedAt = Date.now();
		this.pushEvent(task, 'task.cancelling', '用户请求取消任务，等待后端确认...');
		await this.persist();
		this.notifyChanged();

		if (!this.launching.has(taskId)) {
			await this.interruptTask(task);
		}
	}

	private isCancelling(task: TaskRecord): boolean {
		return task.status === 'cancelling';
	}

	private async interruptTask(task: TaskRecord): Promise<void> {
		try {
			await this.getExecutor(task.backend).cancelTask(task);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			task.native.lastError = message;
			this.pushEvent(task, 'task.cancel_error', `取消请求异常：${message}`);
			if (this.isCancelling(task)) {
				task.status = 'pending_reconcile';
				await this.persist();
				this.notifyChanged();
			}
		}
	}

	public async reconcileTask(taskId: string): Promise<TaskStatus> {
		const task = this.tasks.get(taskId);
		if (!task) {
			throw new Error(`找不到任务 ${taskId}`);
		}
		if (task.status !== 'pending_reconcile') {
			return task.status;
		}
		const executor = this.executors.get(task.backend);
		if (executor?.reconcileTask) {
			const result = await executor.reconcileTask(task);
			if (
				result.status === 'completed' ||
				result.status === 'failed' ||
				result.status === 'cancelled'
			) {
				await this.finalizeTask(task, result.status, result.summary);
				return task.status;
			}
		}
		// 无法自动确认后端结果时，采集当前差异并保持保守状态，交由用户确认取消或重开。
		this.pushEvent(
			task,
			'task.reconcile_checked',
			'未能从后端确认执行终态，请检查工作区后决定结束或重开。',
		);
		await this.persist();
		this.notifyChanged();
		return task.status;
	}

	public async readTaskDiff(
		taskId: string,
		filePath?: string,
		offset = 0,
		limit = 12_000,
	): Promise<{
		taskId: string;
		status: TaskStatus;
		baseline?: { backend: string; headCommit?: string; preExistingDirtyFiles: string[] };
		changedFiles: TaskRecord['artifacts']['changedFiles'];
		diff: string;
		totalChars: number;
		nextOffset: number | null;
		truncated: boolean;
		unverifiedNotes: string[];
	}> {
		const task = this.tasks.get(taskId);
		if (!task) {
			throw new Error(`找不到任务 ${taskId}`);
		}

		let fullDiff = this.diffCache.get(taskId) ?? '';
		if (!fullDiff && this.store) {
			fullDiff = await this.store.readDiff(taskId);
			if (fullDiff) {
				this.diffCache.set(taskId, fullDiff);
			}
		}
		if (!fullDiff) {
			fullDiff = this.executorDiffCache.get(taskId) ?? '';
		}

		const sliced = sliceDiffForRead(fullDiff, filePath, offset, limit);
		return {
			taskId: task.taskId,
			status: task.status,
			baseline: task.artifacts.baseline
				? {
						backend: task.artifacts.baseline.backend,
						headCommit: task.artifacts.baseline.headCommit,
						preExistingDirtyFiles: task.artifacts.baseline.preExistingDirtyFiles,
					}
				: undefined,
			changedFiles: task.artifacts.changedFiles,
			diff: sliced.content,
			totalChars: sliced.totalChars,
			nextOffset: sliced.nextOffset,
			truncated: sliced.truncated,
			unverifiedNotes: task.artifacts.unverifiedNotes,
		};
	}

	public readVerification(
		taskId: string,
		verificationId?: string,
	): {
		taskId: string;
		status: TaskStatus;
		verifications: TaskVerificationRecord[];
		executorStatement?: string;
		unverifiedNotes: string[];
	} {
		const task = this.tasks.get(taskId);
		if (!task) {
			throw new Error(`找不到任务 ${taskId}`);
		}
		const verifications = verificationId
			? task.artifacts.verifications.filter((item) => item.id === verificationId)
			: task.artifacts.verifications;
		return {
			taskId: task.taskId,
			status: task.status,
			verifications,
			executorStatement: task.artifacts.executorStatement,
			unverifiedNotes: task.artifacts.unverifiedNotes,
		};
	}

	public dispose(): void {
		for (const executor of this.executors.values()) {
			executor.dispose();
		}
	}

	private isDuplicateEvent(taskId: string, backendEventId: string): boolean {
		let seen = this.seenBackendEventIds.get(taskId);
		if (!seen) {
			seen = new Set<string>();
			this.seenBackendEventIds.set(taskId, seen);
		}
		if (seen.has(backendEventId)) {
			return true;
		}
		seen.add(backendEventId);
		return false;
	}

	private pushEvent(
		task: TaskRecord,
		type: string,
		summary: string,
		backendEventId?: string,
	): void {
		const nextSeq = (task.events[task.events.length - 1]?.seq ?? 0) + 1;
		task.events.push({
			seq: nextSeq,
			backendEventId,
			type,
			timestamp: Date.now(),
			summary,
		});
		if (task.events.length > MAX_EVENTS_PER_TASK) {
			task.events.splice(0, task.events.length - MAX_EVENTS_PER_TASK);
		}
		task.updatedAt = Date.now();
	}

	private async persist(required = false): Promise<void> {
		if (!this.store) {
			return;
		}
		try {
			await this.store.saveAll(this.listTasks());
		} catch {
			if (required) {
				throw new Error('无法持久化任务登记，Codex 尚未启动。');
			}
		}
	}

	public async startBatch(input: StartBatchInput): Promise<StartBatchResult> {
		await this.init();
		if (!input.tasks.length) {
			throw new Error('批量派工至少需要包含 1 个子任务。');
		}
		const specsByKey = new Map<string, StartBatchTaskSpec>();
		for (const spec of input.tasks) {
			const key = spec.key.trim();
			if (!key) throw new Error('子任务 key 不能为空。');
			if (specsByKey.has(key)) throw new Error(`批量派工存在重复的子任务 key：${key}`);
			specsByKey.set(key, { ...spec, key });
		}

		// 拓扑排序并检测环路。
		const visiting = new Set<string>();
		const visited = new Set<string>();
		const ordered: StartBatchTaskSpec[] = [];
		const visit = (key: string) => {
			if (visited.has(key)) return;
			if (visiting.has(key)) {
				throw new Error(`批量派工依赖存在循环：${key}`);
			}
			const spec = specsByKey.get(key);
			if (!spec) {
				throw new Error(`找不到依赖的子任务 key：${key}`);
			}
			visiting.add(key);
			for (const depKey of spec.dependsOnKeys ?? []) {
				visit(depKey);
			}
			visiting.delete(key);
			visited.add(key);
			ordered.push(spec);
		};
		for (const key of specsByKey.keys()) {
			visit(key);
		}

		const writableCount = ordered.filter((spec) => !spec.readonly).length;
		const autoIsolate = (input.isolateParallelWrites ?? true) && writableCount > 1;
		const batchId = `batch_${crypto.randomUUID().slice(0, 8)}`;
		const keyToTaskId: Record<string, string> = {};
		const created: TaskRecord[] = [];

		for (const spec of ordered) {
			const dependsOn = (spec.dependsOnKeys ?? [])
				.map((depKey) => keyToTaskId[depKey])
				.filter(Boolean);
			const { task } = await this.startTask({
				workspaceRoot: input.workspaceRoot,
				conversationId: input.conversationId,
				originMessageId: input.originMessageId,
				dispatchKey: `${input.batchKey}:${spec.key}`,
				backend: spec.backend,
				model: spec.model,
				permissionMode: spec.permissionMode,
				readonly: spec.readonly,
				isolateWorktree: spec.readonly ? false : (spec.isolateWorktree ?? autoIsolate),
				batchId,
				dependsOn,
				autoReview: spec.autoReview,
				autoReviewBackend: spec.autoReviewBackend,
				brief: spec.brief,
			});
			keyToTaskId[spec.key] = task.taskId;
			created.push(task);
		}

		this.onTrack?.('task.batch.started', {
			batchId,
			tasksCount: created.length,
			writableCount,
			autoIsolate,
		});
		return { batchId, tasks: created, keyToTaskId };
	}

	public getBatchSummary(batchId: string): BatchSummary {
		const members = this.listTasks()
			.filter((task) => task.batchId === batchId && !task.reviewOf)
			.sort((a, b) => a.createdAt - b.createdAt);
		let green = 0;
		let yellow = 0;
		let red = 0;
		let pending = 0;
		const items: BatchSummaryItem[] = members.map((task) => {
			const verificationsPassed = task.artifacts.verifications.filter(
				(v) => v.status === 'passed',
			).length;
			const verificationsFailed = task.artifacts.verifications.filter(
				(v) => v.status === 'failed' || v.status === 'interrupted',
			).length;
			const reviewTask = task.reviewTaskId ? this.tasks.get(task.reviewTaskId) : undefined;
			let light: BatchTaskTrafficLight = 'pending';
			if (
				task.status === 'failed' ||
				task.status === 'cancelled' ||
				verificationsFailed > 0 ||
				task.worktree?.status === 'conflict' ||
				reviewTask?.status === 'failed'
			) {
				light = 'red';
				red++;
			} else if (task.status === 'completed') {
				if (
					(task.autoReview && reviewTask && reviewTask.status !== 'completed') ||
					(verificationsPassed === 0 &&
						task.artifacts.changedFiles.length > 0 &&
						!isReadOnlyTask(task))
				) {
					light = 'yellow';
					yellow++;
				} else {
					light = 'green';
					green++;
				}
			} else {
				pending++;
			}
			return {
				taskId: task.taskId,
				backend: task.backend,
				goal: task.brief.goal,
				status: task.status,
				readonly: isReadOnlyTask(task),
				light,
				changedFilesCount: task.artifacts.changedFiles.length,
				verificationsPassed,
				verificationsFailed,
				reviewTaskId: task.reviewTaskId,
				reviewStatus: reviewTask?.status,
				worktreeStatus: task.worktree?.status,
				worktreeBranch: task.worktree?.branch,
			};
		});
		return { batchId, total: items.length, green, yellow, red, pending, items };
	}

	public async mergeWorktree(taskId: string): Promise<{
		ok: boolean;
		filesChanged: string[];
		error?: string;
	}> {
		await this.init();
		const task = this.tasks.get(taskId);
		if (!task?.worktree) {
			throw new Error(`任务 ${taskId} 没有关联的隔离 Worktree。`);
		}
		if (task.status !== 'completed') {
			throw new Error(`任务 ${taskId} 尚未完成（当前状态：${task.status}），无法合并回主工作区。`);
		}
		if (task.worktree.status === 'merged') {
			return { ok: true, filesChanged: [] };
		}
		const result = await mergeTaskWorktree(task.worktree);
		if (result.ok) {
			task.worktree.status = 'merged';
			task.worktree.mergedAt = Date.now();
			task.worktree.mergeError = undefined;
			this.pushEvent(
				task,
				'task.worktree.merged',
				`已将隔离分支 ${task.worktree.branch} 合并回主工作区（${result.filesChanged.length} 个文件）`,
			);
		} else {
			task.worktree.status = 'conflict';
			task.worktree.mergeError = result.error;
			this.pushEvent(task, 'task.worktree.conflict', result.error ?? '合并发生冲突');
		}
		this.onTrack?.('task.worktree.merge', {
			taskId,
			ok: result.ok,
			filesChangedCount: result.filesChanged.length,
		});
		await this.persist();
		this.notifyChanged();
		return result;
	}

	public async discardWorktree(taskId: string): Promise<void> {
		await this.init();
		const task = this.tasks.get(taskId);
		if (!task?.worktree) {
			throw new Error(`任务 ${taskId} 没有关联的隔离 Worktree。`);
		}
		await discardTaskWorktree(task.worktree);
		task.worktree.status = 'discarded';
		this.pushEvent(task, 'task.worktree.discarded', `已清理隔离分支 ${task.worktree.branch}`);
		await this.persist();
		this.notifyChanged();
	}

	private async pickCrossReviewBackend(sourceBackend: TaskBackend): Promise<TaskBackend> {
		const candidates: TaskBackend[] = ['codex', 'traex', 'pi', 'gemini'].filter(
			(b): b is TaskBackend => b !== sourceBackend && this.executors.has(b as TaskBackend),
		);
		for (const candidate of candidates) {
			const avail = await this.getExecutor(candidate)
				.checkAvailability()
				.catch(() => ({ available: false }));
			if (avail.available) {
				return candidate;
			}
		}
		return sourceBackend;
	}

	private async triggerAutoCrossReview(task: TaskRecord): Promise<void> {
		try {
			const reviewerBackend =
				task.autoReviewBackend ?? (await this.pickCrossReviewBackend(task.backend));
			const { task: reviewTask } = await this.startReview(task.taskId, reviewerBackend);
			task.reviewTaskId = reviewTask.taskId;
			this.pushEvent(
				task,
				'task.auto_review.started',
				`已自动触发异构只读验收（${TASK_BACKEND_LABEL[reviewerBackend]}：${reviewTask.taskId}）`,
			);
			await this.persist();
			this.notifyChanged();
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			this.pushEvent(task, 'task.auto_review.failed', `自动验收启动失败：${msg}`);
			await this.persist();
			this.notifyChanged();
		}
	}

	private async advanceDependentTasks(
		finishedTaskId: string,
		finalStatus: 'completed' | 'failed' | 'cancelled',
	): Promise<void> {
		const dependents = [...this.tasks.values()].filter(
			(candidate) => candidate.status === 'queued' && candidate.dependsOn?.includes(finishedTaskId),
		);
		if (!dependents.length) return;

		for (const depTask of dependents) {
			if (finalStatus !== 'completed') {
				depTask.status = 'cancelled';
				depTask.completedAt = Date.now();
				depTask.updatedAt = depTask.completedAt;
				depTask.native.lastError = `前置依赖任务 ${finishedTaskId} 未成功完成（${finalStatus}），已自动取消。`;
				this.pushEvent(depTask, 'task.cancelled', depTask.native.lastError);
				await this.persist();
				this.notifyChanged();
				await this.advanceDependentTasks(depTask.taskId, 'cancelled');
				continue;
			}

			const allReady = (depTask.dependsOn ?? []).every(
				(id) => this.tasks.get(id)?.status === 'completed',
			);
			if (!allReady) continue;

			// 将上游完成任务的摘要与变更文件注入下游 contextRefs，便于接力。
			for (const upstreamId of depTask.dependsOn ?? []) {
				const upstream = this.tasks.get(upstreamId);
				if (!upstream) continue;
				const label = `上游任务 ${upstream.taskId}`;
				if (depTask.brief.contextRefs.some((ref) => ref.label === label)) continue;
				depTask.brief.contextRefs.push({
					kind: 'note',
					label,
					snapshot: JSON.stringify({
						goal: upstream.brief.goal,
						backend: upstream.backend,
						changedFiles: upstream.artifacts.changedFiles.map((f) => f.path),
						executorStatement: upstream.artifacts.executorStatement?.slice(0, 1_000),
					}),
				});
			}

			depTask.status = 'registered';
			depTask.updatedAt = Date.now();
			this.pushEvent(depTask, 'task.ready', '所有前置依赖已完成，开始启动执行。');
			await this.persist();
			this.notifyChanged();
			this.launching.add(depTask.taskId);
			void this.launchTask(depTask).finally(() => this.launching.delete(depTask.taskId));
		}
	}

	private notifyChanged(): void {
		this.onChange?.();
	}
}
