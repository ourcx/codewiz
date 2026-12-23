import { isExecutionPermissionMode } from '../../shared/execution-permissions.js';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';

import { isTaskBackend, TASK_BACKEND_LABEL, type TaskBackend } from '../../shared/agent-routing.js';
import { defineAgentTool } from '../tool.js';
import { readCurrentWorkspaceDiff, sliceDiffForRead } from './evidence.js';
import type { SidebarTaskService } from './serviceClient.js';
import type { TaskContextRef } from './types.js';

export interface TaskToolsHostContext {
	taskManager: SidebarTaskService;
	getWorkspaceRoot: () => string;
	getConversationId: () => string;
	getOriginMessageId: () => string;
	getDefaultContextRefs?: () => TaskContextRef[];
}

export function toStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) {
		return [];
	}
	return value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
}

export function toContextRefs(value: unknown): TaskContextRef[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const refs: TaskContextRef[] = [];
	for (const item of value) {
		if (!item || typeof item !== 'object') {
			continue;
		}
		const obj = item as Record<string, unknown>;
		const label = typeof obj.label === 'string' ? obj.label.trim() : '';
		const pathVal = typeof obj.path === 'string' ? obj.path.trim() : undefined;
		if (!label && !pathVal) {
			continue;
		}
		const rawKind = typeof obj.kind === 'string' ? obj.kind : 'file';
		const kind: TaskContextRef['kind'] =
			rawKind === 'selection' || rawKind === 'diff' || rawKind === 'doc' || rawKind === 'note'
				? rawKind
				: 'file';
		refs.push({
			kind,
			label: label || pathVal || 'context',
			path: pathVal,
			lineStart: typeof obj.lineStart === 'number' ? obj.lineStart : undefined,
			lineEnd: typeof obj.lineEnd === 'number' ? obj.lineEnd : undefined,
			snapshot: typeof obj.snapshot === 'string' ? obj.snapshot : undefined,
			snapshotTruncated: obj.snapshotTruncated === true ? true : undefined,
			source: typeof obj.source === 'string' ? obj.source : undefined,
			dirtyEditorSnapshot: Boolean(obj.dirtyEditorSnapshot),
		});
	}
	return refs;
}

/**
 * 面向主对话（Gemini）的任务调控与只读证据工具集：
 * - start_agent_task：把用户明确批准的实现意图整理成结构化派工单并交给 Codex 后台执行（立即返回 taskId）
 * - get_task：查询任务状态、进度摘要、补充指令与产物索引
 * - read_task_diff：按文件/分页读取任务前后真实差异及归属标注
 * - read_verification：读取任务实际执行的验证命令、退出码与输出片段
 * - append_task_instruction：向进行中的任务追加补充条件
 * - read_workspace_file / read_workspace_diff：轻量只读上下文查询，用于讨论和解释当前工作区改动
 */
export function makeTaskControlTools(host: TaskToolsHostContext) {
	const startCodexTaskTool = defineAgentTool<Record<string, unknown>>({
		name: 'start_agent_task',
		description:
			'仅在用户明确要求实现、修改代码或执行改动后调用。将需求整理为可独立执行的派工单并交给选定的后台执行端，立即返回 taskId，用户可继续与主对话聊天。用户要求“先讨论”“能不能改”“只解释”时禁止调用。',
		inputSchema: {
			type: 'object',
			properties: {
				backend: {
					type: 'string',
					enum: ['codex', 'gemini', 'traex', 'pi'],
					description: '执行端；用户指定时必须匹配。',
				},
				readonly: {
					type: 'boolean',
					description: '可选。是否为只读分析/调研任务（不占写锁，可与写任务并发）。',
				},
				isolateWorktree: {
					type: 'boolean',
					description: '可选。是否在独立 Git Worktree 中执行写任务，支持多任务并行写。',
				},
				autoReview: {
					type: 'boolean',
					description: '可选。完成后是否自动触发异构模型只读验收。',
				},
				autoReviewBackend: {
					type: 'string',
					enum: ['codex', 'gemini', 'traex', 'pi'],
					description: '可选。自动验收使用的后端，缺省自动选异构后端。',
				},
				goal: {
					type: 'string',
					description:
						'清晰、可独立理解的任务目标（不要只写“按第二个方案改”，要展开具体方案内容）。',
				},
				continueFromTaskId: {
					type: 'string',
					description: '可选。承接同一项目中用户所指任务的约束及证据索引。',
				},
				scope: {
					type: 'array',
					items: { type: 'string' },
					description: '涉及的文件路径或模块范围。',
				},
				constraints: {
					type: 'array',
					items: { type: 'string' },
					description: '必须遵守的约束条件（如保留暂存区行为、不改某接口等）。',
				},
				acceptance: {
					type: 'array',
					items: { type: 'string' },
					description: '验收条件或需要运行的测试目标。',
				},
				contextRefs: {
					type: 'array',
					items: {
						type: 'object',
						properties: {
							kind: { type: 'string', enum: ['file', 'selection', 'diff', 'doc', 'note'] },
							label: { type: 'string' },
							path: { type: 'string' },
							lineStart: { type: 'number' },
							lineEnd: { type: 'number' },
							snapshot: { type: 'string' },
						},
					},
					description: '相关文件定位或参考上下文引用。',
				},
			},
			required: ['goal'],
		},
		category: 'task',
		sideEffect: 'none',
		approval: 'never',
		handler: async (args, ctx) => {
			const route = ctx.metadata?.execution;
			const coordinator = ctx.metadata?.assistant;
			if (
				route === 'self' &&
				coordinator !== 'codex' &&
				coordinator !== 'traex' &&
				coordinator !== 'pi'
			) {
				return { error: '本轮由当前助手直接处理，无需派工。' };
			}
			const backend =
				route === 'self' &&
				(coordinator === 'codex' || coordinator === 'traex' || coordinator === 'pi')
					? coordinator
					: isTaskBackend(route)
						? route
						: isTaskBackend(args.backend)
							? args.backend
							: coordinator === 'codex'
								? 'gemini'
								: 'codex';
			const leadExecutors = ctx.metadata?.leadExecutors;
			if (
				Array.isArray(leadExecutors) &&
				(!isTaskBackend(args.backend) || !leadExecutors.includes(args.backend))
			) {
				return { error: '请指定这轮已参与讨论的执行端。' };
			}
			const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
			if (!goal) {
				return { error: 'goal 不能为空。' };
			}
			const originMessageId = host.getOriginMessageId();
			const workspaceRoot = ctx.workspace?.root ?? host.getWorkspaceRoot();
			// 使用 originMessageId + goal 摘要构成稳定 dispatchKey，保证同轮重试幂等。
			const dispatchHash = crypto
				.createHash('sha256')
				.update(`${originMessageId}:${goal}`)
				.digest('hex')
				.slice(0, 12);
			const dispatchKey = `${originMessageId}:${dispatchHash}`;

			const defaultRefs = host.getDefaultContextRefs?.() ?? [];
			const explicitRefs = toContextRefs(args.contextRefs);
			const mergedRefs = [
				...explicitRefs,
				...defaultRefs,
				...toContextRefs(ctx.metadata?.discussionRefs),
			];

			const preferredModels = ctx.metadata?.defaultModels as Record<string, string> | undefined;
			const selectedModel =
				route === 'self'
					? ctx.metadata?.assistantModel
					: route === backend
						? ctx.metadata?.executionModel
						: undefined;
			const { task, deduplicated } = await host.taskManager.startTask({
				permissionMode: isExecutionPermissionMode(ctx.metadata?.executionPermissionMode)
					? ctx.metadata.executionPermissionMode
					: undefined,
				model: typeof selectedModel === 'string' ? selectedModel : preferredModels?.[backend],
				workspaceRoot,
				backend,
				conversationId: host.getConversationId(),
				originMessageId,
				dispatchKey,
				readonly: args.readonly === true ? true : undefined,
				isolateWorktree: args.isolateWorktree === true ? true : undefined,
				autoReview: args.autoReview === true ? true : undefined,
				autoReviewBackend: isTaskBackend(args.autoReviewBackend)
					? args.autoReviewBackend
					: undefined,
				continueFromTaskId:
					typeof args.continueFromTaskId === 'string' ? args.continueFromTaskId : undefined,
				brief: {
					goal,
					scope: toStringArray(args.scope),
					constraints: toStringArray(args.constraints),
					acceptance: toStringArray(args.acceptance),
					contextRefs: mergedRefs,
				},
			});

			return {
				taskId: task.taskId,
				status: task.status,
				model: task.model,
				deduplicated,
				workspaceRoot: task.workspaceRoot,
				reviewOf: task.reviewOf,
				brief: task.brief,
				message: deduplicated
					? `该派工已存在（${task.taskId}），未重复启动。`
					: `已派发后台 ${TASK_BACKEND_LABEL[backend]} 任务（${task.taskId}），侧栏任务卡将实时展示进度与审批。`,
			};
		},
	});

	const getTaskTool = defineAgentTool<Record<string, unknown>>({
		name: 'get_task',
		description:
			'查询指定 taskId（或省略时列出最近任务）的状态、进度摘要、补充指令和产物索引（变更文件与验证记录概览）。',
		inputSchema: {
			type: 'object',
			properties: {
				taskId: {
					type: 'string',
					description: '任务 ID；省略时返回最近任务列表摘要。',
				},
			},
		},
		category: 'task',
		sideEffect: 'read',
		approval: 'never',
		handler: async (args) => {
			const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
			if (!taskId) {
				return {
					tasks: host.taskManager
						.listTasks()
						.slice(0, 10)
						.map((task) => ({
							taskId: task.taskId,
							status: task.status,
							goal: task.brief.goal,
							createdAt: task.createdAt,
							completedAt: task.completedAt,
							changedFilesCount: task.artifacts.changedFiles.length,
							verificationsCount: task.artifacts.verifications.length,
						})),
				};
			}
			const task = host.taskManager.getTask(taskId);
			if (!task) {
				return { error: `找不到任务 ${taskId}` };
			}
			return {
				taskId: task.taskId,
				status: task.status,
				workspaceRoot: task.workspaceRoot,
				reviewOf: task.reviewOf,
				brief: task.brief,
				native: task.native,
				instructions: task.instructions,
				pendingApprovals: task.pendingApprovals.filter((item) => item.status === 'pending'),
				recentEvents: task.events.slice(-10),
				artifactsSummary: {
					baselineBackend: task.artifacts.baseline?.backend ?? 'none',
					changedFiles: task.artifacts.changedFiles,
					verifications: task.artifacts.verifications.map((v) => ({
						id: v.id,
						command: v.command,
						status: v.status,
						exitCode: v.exitCode,
					})),
					executorStatement: task.artifacts.executorStatement,
					unverifiedNotes: task.artifacts.unverifiedNotes,
				},
			};
		},
	});

	const readTaskDiffTool = defineAgentTool<Record<string, unknown>>({
		name: 'read_task_diff',
		description:
			'按任务 ID 读取实际代码差异（支持按 filePath 过滤和 offset/limit 分页），并返回基线与文件归属提示。解释改动前必须调用此工具查证。',
		inputSchema: {
			type: 'object',
			properties: {
				taskId: { type: 'string', description: '任务 ID' },
				filePath: { type: 'string', description: '可选，只读取指定相对路径文件的 diff' },
				offset: { type: 'number', description: '可选，字符偏移量，用于分页读取' },
				limit: { type: 'number', description: '可选，单次返回最大字符数（默认 12000）' },
			},
			required: ['taskId'],
		},
		category: 'task',
		sideEffect: 'read',
		approval: 'never',
		handler: async (args) => {
			const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
			if (!taskId) {
				return { error: 'taskId 不能为空。' };
			}
			return host.taskManager.readTaskDiff(
				taskId,
				typeof args.filePath === 'string' ? args.filePath : undefined,
				typeof args.offset === 'number' ? args.offset : 0,
				typeof args.limit === 'number' ? args.limit : 12_000,
			);
		},
	});

	const readVerificationTool = defineAgentTool<Record<string, unknown>>({
		name: 'read_verification',
		description:
			'读取指定任务实际执行过的验证/测试命令、工作目录、退出码与输出片段，区分真实命令结果与执行端文本陈述。',
		inputSchema: {
			type: 'object',
			properties: {
				taskId: { type: 'string', description: '任务 ID' },
				verificationId: { type: 'string', description: '可选，单条验证记录 ID' },
			},
			required: ['taskId'],
		},
		category: 'task',
		sideEffect: 'read',
		approval: 'never',
		handler: async (args) => {
			const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
			if (!taskId) {
				return { error: 'taskId 不能为空。' };
			}
			return host.taskManager.readVerification(
				taskId,
				typeof args.verificationId === 'string' ? args.verificationId : undefined,
			);
		},
	});

	const appendTaskInstructionTool = defineAgentTool<Record<string, unknown>>({
		name: 'append_task_instruction',
		description:
			'仅当用户明确要求给某个正在执行的任务补充新条件/新要求时调用。普通提问不要调用此工具。',
		inputSchema: {
			type: 'object',
			properties: {
				taskId: { type: 'string', description: '目标任务 ID' },
				instruction: { type: 'string', description: '清晰、自包含的补充条件或要求' },
			},
			required: ['taskId', 'instruction'],
		},
		category: 'task',
		sideEffect: 'none',
		approval: 'never',
		handler: async (args) => {
			const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
			const instruction = typeof args.instruction === 'string' ? args.instruction.trim() : '';
			if (!taskId || !instruction) {
				return { error: 'taskId 和 instruction 均不能为空。' };
			}
			return host.taskManager.appendInstruction(taskId, instruction, host.getOriginMessageId());
		},
	});

	const readWorkspaceFileTool = defineAgentTool<Record<string, unknown>>({
		name: 'read_workspace_file',
		description:
			'只读查看当前工作区内的指定文件内容（带行号与分页），用于回答代码结构、行为分析和方案讨论，不修改工作区。',
		inputSchema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: '工作区内相对路径' },
				startLine: { type: 'number', description: '起始行号（1-based，默认 1）' },
				endLine: { type: 'number', description: '结束行号（1-based，默认 startLine + 200）' },
			},
			required: ['path'],
		},
		category: 'task',
		sideEffect: 'read',
		approval: 'never',
		handler: async (args, ctx) => {
			const relPath = typeof args.path === 'string' ? args.path.trim() : '';
			if (!relPath) {
				return { error: 'path 不能为空。' };
			}
			if (!ctx.workspace) {
				return { error: '当前会话未绑定工作区沙箱，无法读取文件。' };
			}
			const content = await ctx.workspace.readText(relPath);
			const lines = content.split(/\r?\n/);
			const startLine = Math.max(
				1,
				typeof args.startLine === 'number' ? Math.floor(args.startLine) : 1,
			);
			const endLine = Math.min(
				lines.length,
				typeof args.endLine === 'number' ? Math.floor(args.endLine) : startLine + 200,
			);
			const numbered = lines
				.slice(startLine - 1, endLine)
				.map((line, idx) => `${startLine + idx}: ${line}`)
				.join('\n');
			return {
				path: relPath,
				totalLines: lines.length,
				startLine,
				endLine,
				content: numbered,
				truncated: endLine < lines.length,
			};
		},
	});

	const readWorkspaceDiffTool = defineAgentTool<Record<string, unknown>>({
		name: 'read_workspace_diff',
		description:
			'只读查看当前工作区的未提交 Git 差异（无 taskId 时使用，例如用户问“我自己刚刚改了什么”）。',
		inputSchema: {
			type: 'object',
			properties: {
				filePath: { type: 'string', description: '可选，只查看指定文件差异' },
				offset: { type: 'number', description: '可选，分页偏移量' },
				limit: { type: 'number', description: '可选，最大返回字符数（默认 12000）' },
			},
		},
		category: 'task',
		sideEffect: 'read',
		approval: 'never',
		handler: async (args, ctx) => {
			const workspaceRoot = ctx.workspace?.root ?? host.getWorkspaceRoot();
			try {
				await fs.access(workspaceRoot);
			} catch {
				return { error: `工作区目录不可访问：${workspaceRoot}` };
			}
			const result = await readCurrentWorkspaceDiff(
				workspaceRoot,
				typeof args.filePath === 'string' ? args.filePath : undefined,
			);
			const sliced = sliceDiffForRead(
				result.diff,
				typeof args.filePath === 'string' ? args.filePath : undefined,
				typeof args.offset === 'number' ? args.offset : 0,
				typeof args.limit === 'number' ? args.limit : 12_000,
			);
			return {
				scope: result.scope,
				isGitRepo: result.isGitRepo,
				changedFiles: result.changedFiles,
				diff: sliced.content,
				totalChars: sliced.totalChars,
				nextOffset: sliced.nextOffset,
				truncated: sliced.truncated,
				warning: result.warning,
			};
		},
	});

	const reviewTool = defineAgentTool<{ taskId: string; backend?: TaskBackend }>({
		name: 'start_task_review',
		description:
			'When the user requests independent acceptance, start a new read-only review of a completed task. Default reviewer is Codex; use backend when the user names a reviewer.',
		inputSchema: {
			type: 'object',
			properties: {
				taskId: { type: 'string' },
				backend: { type: 'string', enum: ['codex', 'gemini', 'traex', 'pi'] },
			},
			required: ['taskId'],
		},
		category: 'task',
		sideEffect: 'none',
		approval: 'never',
		handler: async ({ taskId, backend }) => {
			const { task } = await host.taskManager.startReview(
				taskId,
				isTaskBackend(backend) ? backend : undefined,
			);
			return { taskId: task.taskId, reviewOf: task.reviewOf, status: task.status };
		},
	});

	const startBatchTool = defineAgentTool<Record<string, unknown>>({
		name: 'start_agent_batch',
		description:
			'将一个复杂需求拆解为多个可并行或有先后依赖（DAG）的子任务批量派发给多个执行端。多写任务默认自动启用 Git Worktree 隔离，并支持完成后自动触发异构模型只读验收。',
		inputSchema: {
			type: 'object',
			properties: {
				isolateParallelWrites: {
					type: 'boolean',
					description: '多写任务是否自动使用独立 Git Worktree 隔离（默认 true）。',
				},
				tasks: {
					type: 'array',
					items: {
						type: 'object',
						properties: {
							key: { type: 'string', description: '批次内唯一标识（供 dependsOnKeys 引用）。' },
							goal: { type: 'string', description: '子任务清晰目标。' },
							backend: { type: 'string', enum: ['codex', 'gemini', 'traex', 'pi'] },
							readonly: { type: 'boolean' },
							dependsOnKeys: { type: 'array', items: { type: 'string' } },
							autoReview: { type: 'boolean' },
							autoReviewBackend: { type: 'string', enum: ['codex', 'gemini', 'traex', 'pi'] },
							scope: { type: 'array', items: { type: 'string' } },
							constraints: { type: 'array', items: { type: 'string' } },
							acceptance: { type: 'array', items: { type: 'string' } },
						},
						required: ['key', 'goal'],
					},
				},
			},
			required: ['tasks'],
		},
		category: 'task',
		sideEffect: 'none',
		approval: 'never',
		handler: async (args, ctx) => {
			const rawTasks = Array.isArray(args.tasks) ? args.tasks : [];
			if (!rawTasks.length) {
				return { error: 'tasks 不能为空。' };
			}
			const originMessageId = host.getOriginMessageId();
			const workspaceRoot = ctx.workspace?.root ?? host.getWorkspaceRoot();
			const defaultRefs = host.getDefaultContextRefs?.() ?? [];
			const preferredModels = ctx.metadata?.defaultModels as Record<string, string> | undefined;
			const permissionMode = isExecutionPermissionMode(ctx.metadata?.executionPermissionMode)
				? ctx.metadata.executionPermissionMode
				: undefined;

			const specs = rawTasks.map((entry, idx) => {
				const item = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
				const key =
					typeof item.key === 'string' && item.key.trim() ? item.key.trim() : `t${idx + 1}`;
				const backend = isTaskBackend(item.backend) ? item.backend : undefined;
				return {
					key,
					backend,
					model: backend ? preferredModels?.[backend] : undefined,
					permissionMode,
					readonly: item.readonly === true ? true : undefined,
					dependsOnKeys: toStringArray(item.dependsOnKeys),
					autoReview: item.autoReview === true ? true : undefined,
					autoReviewBackend: isTaskBackend(item.autoReviewBackend)
						? item.autoReviewBackend
						: undefined,
					brief: {
						goal: typeof item.goal === 'string' ? item.goal.trim() : '',
						scope: toStringArray(item.scope),
						constraints: toStringArray(item.constraints),
						acceptance: toStringArray(item.acceptance),
						contextRefs: [...toContextRefs(item.contextRefs), ...defaultRefs],
					},
				};
			});

			const batchHash = crypto
				.createHash('sha256')
				.update(`${originMessageId}:${specs.map((s) => `${s.key}:${s.brief.goal}`).join('|')}`)
				.digest('hex')
				.slice(0, 12);

			const result = await host.taskManager.startBatch({
				workspaceRoot,
				conversationId: host.getConversationId(),
				originMessageId,
				batchKey: `${originMessageId}:${batchHash}`,
				isolateParallelWrites:
					typeof args.isolateParallelWrites === 'boolean' ? args.isolateParallelWrites : undefined,
				tasks: specs,
			});
			return {
				batchId: result.batchId,
				keyToTaskId: result.keyToTaskId,
				tasks: result.tasks.map((task) => ({
					taskId: task.taskId,
					backend: task.backend,
					status: task.status,
					goal: task.brief.goal,
					dependsOn: task.dependsOn,
					isolateWorktree: task.isolateWorktree,
				})),
			};
		},
	});

	const getBatchSummaryTool = defineAgentTool<{ batchId: string }>({
		name: 'get_batch_summary',
		description:
			'查询指定 batchId 的批量验收红绿灯总览（每个子任务状态、变更文件数、验证通过/失败数、自动验收状态、Worktree 合并状态）。',
		inputSchema: {
			type: 'object',
			properties: {
				batchId: { type: 'string', description: '批次 ID（如 batch_xxxxxxxx）' },
			},
			required: ['batchId'],
		},
		category: 'task',
		sideEffect: 'read',
		approval: 'never',
		handler: async ({ batchId }) => {
			if (!batchId?.trim()) return { error: 'batchId 不能为空。' };
			return host.taskManager.getBatchSummary(batchId.trim());
		},
	});

	const mergeWorktreeTool = defineAgentTool<{ taskId: string }>({
		name: 'merge_task_worktree',
		description:
			'将已完成的隔离 Git Worktree 任务改动安全合并回主工作区（先校验冲突，无冲突后应用并清理临时 worktree）。',
		inputSchema: {
			type: 'object',
			properties: {
				taskId: { type: 'string', description: '已完成任务的 taskId' },
			},
			required: ['taskId'],
		},
		category: 'task',
		sideEffect: 'write',
		approval: 'always',
		handler: async ({ taskId }) => {
			if (!taskId?.trim()) return { error: 'taskId 不能为空。' };
			return host.taskManager.mergeWorktree(taskId.trim());
		},
	});

	return [
		startCodexTaskTool,
		startBatchTool,
		getBatchSummaryTool,
		mergeWorktreeTool,
		reviewTool,
		getTaskTool,
		readTaskDiffTool,
		readVerificationTool,
		appendTaskInstructionTool,
		readWorkspaceFileTool,
		readWorkspaceDiffTool,
	];
}
