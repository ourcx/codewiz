import { resolveExecutionPermissionMode } from '../../shared/execution-permissions.js';
import { terminalToolNeedsApproval } from '../terminal/commandGuard.js';
import { randomUUID } from 'node:crypto';
import {
	createLLMClient,
	normalizeLLMSettings,
	type LLMSettings,
} from '../../integrations/llm/index.js';
import { runAgent } from '../loop.js';
import type { ToolRegistry } from '../registry.js';
import { WorkspaceFileSandbox } from '../sandbox/workspaceFiles.js';
import type {
	TaskApprovalRecord,
	TaskExecutor,
	TaskExecutorCallbacks,
	TaskRecord,
} from '../tasks/types.js';

export class GeminiTaskExecutor implements TaskExecutor {
	public readonly id = 'gemini' as const;
	private readonly controllers = new Map<string, AbortController>();
	private readonly approvals = new Map<string, (approved: boolean) => void>();

	public constructor(
		private readonly getSettings: () => Promise<LLMSettings>,
		private readonly getTools: () => ToolRegistry,
	) {}

	public async checkAvailability() {
		const settings = await this.getSettings();
		return settings.apiKey.trim()
			? { available: true }
			: { available: false, reason: '请在设置中保存 Google Gemini API Key。' };
	}

	public async startTask(task: TaskRecord, prompt: string, callbacks: TaskExecutorCallbacks) {
		const base = await this.getSettings();
		const settings = normalizeLLMSettings({ ...base, model: task.model || base.model });
		const executionPermissionMode =
			task.reviewOf || task.readonly
				? 'ask'
				: resolveExecutionPermissionMode(
						task.permissionMode ?? settings.terminalSettings.permissionMode,
					);
		const terminalSettings = {
			...settings.terminalSettings,
			permissionMode: executionPermissionMode,
			sandboxEnabled:
				executionPermissionMode !== 'full-access' && settings.terminalSettings.sandboxEnabled,
		};
		const cwd = task.executionWorkspaceRoot ?? task.workspaceRoot;
		const client = createLLMClient(settings);
		const workspace = await WorkspaceFileSandbox.create(cwd);
		const controller = new AbortController();
		this.controllers.set(task.taskId, controller);
		const turnId = randomUUID();
		const timer = setTimeout(
			() => controller.abort(new Error('Gemini 执行超时')),
			settings.codewizSettings.defaultTimeoutMs,
		);
		const commands = new Map<string, string>();
		callbacks.onNativeIds?.({ turnId });
		void runAgent(client, this.getTools(), {
			model: settings.model,
			messages: [
				{
					role: 'system',
					content:
						'你是 Gemini 执行者。完成当前派工单，使用宿主工具核对文件、实施修改并运行验收。只执行已授权的范围。用最终回复说明变更和验证。',
				},
				{ role: 'user', content: prompt },
			],
			workspace,
			metadata: {
				executionPermissionMode,
				terminalPolicySnapshot: terminalSettings,
				permissionMode: task.reviewOf || task.readonly ? 'plan' : undefined,
			},
			signal: controller.signal,
			maxSteps: null,
			onAssistantMessage: (message) => {
				if (typeof message.content === 'string' && message.content.trim()) {
					callbacks.onAgentMessageComplete?.(message.content);
				}
			},
			onToolStart: async (tool, args, id) => {
				if (controller.signal.aborted) {
					return false;
				}
				const command = typeof args.command === 'string' ? args.command : undefined;
				const needsApproval =
					executionPermissionMode !== 'full-access' &&
					(tool.name !== 'terminal_execute' ||
						terminalToolNeedsApproval(args, cwd, terminalSettings));
				const approved =
					!needsApproval ||
					(await new Promise<boolean>((resolve) => {
						const abort = () => respond(false);
						const respond = (value: boolean) => {
							controller.signal.removeEventListener('abort', abort);
							this.approvals.delete(id);
							resolve(value);
						};
						this.approvals.set(id, respond);
						controller.signal.addEventListener('abort', abort, { once: true });
						callbacks.onApprovalRequested?.({
							backendRequestId: id,
							kind: 'command',
							summary: tool.name,
							command,
							target: command,
						});
					}));
				if (approved && command) {
					commands.set(id, command);
					callbacks.onCommandStarted?.({ id, command, cwd });
				}
				return approved;
			},
			onToolResult: (_tool, result, id) => {
				const command = commands.get(id);
				if (!command) {
					return;
				}
				commands.delete(id);
				const output = result as {
					exitCode?: number;
					cwd?: string;
					stdout?: string;
					timedOut?: boolean;
					blocked?: boolean;
				};
				callbacks.onCommandCompleted?.({
					id,
					command,
					cwd: output?.cwd ?? cwd,
					exitCode: output?.exitCode ?? null,
					status:
						output?.timedOut || output?.blocked || controller.signal.aborted
							? 'interrupted'
							: output?.exitCode === 0
								? 'passed'
								: 'failed',
					output: output?.stdout ?? '',
				});
			},
		})
			.then(
				(result) =>
					callbacks.onTurnCompleted?.({
						status: controller.signal.aborted
							? 'cancelled'
							: result.stoppedByTokenLimit
								? 'failed'
								: 'completed',
						finalText: result.lastAssistantText,
					}),
				(error: unknown) =>
					callbacks.onTurnCompleted?.({
						status:
							controller.signal.reason instanceof Error
								? 'failed'
								: controller.signal.aborted
									? 'cancelled'
									: 'failed',
						error: error instanceof Error ? error.message : String(error),
					}),
			)
			.finally(() => {
				clearTimeout(timer);
				this.controllers.delete(task.taskId);
			});
		return { turnId };
	}

	public async steerTask() {
		return {
			deliveryStatus: 'rejected' as const,
			reason: 'Gemini 后台任务当前不接受实时追加指令。',
		};
	}

	public async cancelTask(task: TaskRecord) {
		const controller = this.controllers.get(task.taskId);
		if (!controller) {
			throw new Error('找不到活跃 Gemini 任务。');
		}
		controller.abort();
	}

	public async respondApproval(_task: TaskRecord, approval: TaskApprovalRecord, approved: boolean) {
		const respond = this.approvals.get(String(approval.backendRequestId));
		if (!respond) {
			throw new Error('审批请求已失效。');
		}
		respond(approved);
	}

	public dispose() {
		for (const controller of this.controllers.values()) {
			controller.abort();
		}
	}
}
