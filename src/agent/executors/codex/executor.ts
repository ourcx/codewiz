import {
	nativeApprovalResponse,
	nativeThreadPermissions,
	readNativeApproval,
} from './permissions.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type {
	ExecutorAvailability,
	InstructionDeliveryStatus,
	TaskApprovalRecord,
	TaskExecutor,
	TaskExecutorCallbacks,
	TaskRecord,
	TaskStatus,
} from '../../tasks/types.js';
import { chooseNativeModel, nativeModelError } from './models.js';
import { CodexAppServerClient } from './client.js';
import {
	asNumber,
	asRecord,
	asString,
	buildUserTextInput,
	extractThreadIdFromParams,
	extractTurnIdFromParams,
	type JsonRpcId,
	type JsonRpcNotification,
	type JsonRpcRequest,
} from './protocol.js';

const execFileAsync = promisify(execFile);

interface ActiveSessionBinding {
	taskId: string;
	threadId: string;
	turnId?: string;
	callbacks: TaskExecutorCallbacks;
	lastAgentMessage?: string;
	pendingPermissionGrants: Map<JsonRpcId, Record<string, unknown>>;
	canRequestApproval: boolean;
}

export interface CodexTaskExecutorOptions {
	codexBinary?: string;
	approvalPolicy?: 'untrusted' | 'on-request' | 'never';
	sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
}

export class CodexTaskExecutor implements TaskExecutor {
	public readonly id = 'codex' as const;
	private readonly codexBinary: string;
	private readonly approvalPolicy: 'untrusted' | 'on-request' | 'never';
	private readonly sandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access';
	private client?: CodexAppServerClient;
	private readonly bindingsByThread = new Map<string, ActiveSessionBinding>();
	private readonly bindingsByTask = new Map<string, ActiveSessionBinding>();

	public constructor(options: CodexTaskExecutorOptions = {}) {
		this.codexBinary = options.codexBinary ?? 'codex';
		this.approvalPolicy = options.approvalPolicy ?? 'on-request';
		this.sandboxMode = options.sandboxMode ?? 'workspace-write';
	}

	public async checkAvailability(): Promise<ExecutorAvailability> {
		try {
			const { stdout } = await execFileAsync(this.codexBinary, ['--version'], {
				timeout: 5_000,
				windowsHide: true,
			});
			const version = stdout.trim();
			return { available: true, version };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				available: false,
				reason: `未检测到可用的 ${this.codexBinary} CLI（${message}）。`,
			};
		}
	}

	public async startTask(
		task: TaskRecord,
		prompt: string,
		callbacks: TaskExecutorCallbacks,
	): Promise<{ threadId?: string; turnId?: string }> {
		const cwd = task.executionWorkspaceRoot ?? task.workspaceRoot;
		const client = await this.ensureClient(cwd);
		const model = await chooseNativeModel(client, task.model);

		const permissions =
			task.reviewOf || task.readonly
				? nativeThreadPermissions('read-only')
				: task.permissionMode
					? nativeThreadPermissions(task.permissionMode)
					: { approvalPolicy: this.approvalPolicy, sandbox: this.sandboxMode };
		const threadResponse = asRecord(
			await client.request('thread/start', {
				model,
				cwd,
				...permissions,
			}),
		);
		const threadId = asString(asRecord(threadResponse?.thread)?.id);
		if (!threadId) {
			throw new Error('Codex App Server 未返回有效的 thread.id。');
		}

		const binding: ActiveSessionBinding = {
			taskId: task.taskId,
			pendingPermissionGrants: new Map(),
			canRequestApproval: permissions.approvalPolicy !== 'never',
			threadId,
			callbacks,
		};
		this.bindingsByThread.set(threadId, binding);
		this.bindingsByTask.set(task.taskId, binding);
		callbacks.onNativeIds?.({ threadId });

		const turnResponse = asRecord(
			await client.request('turn/start', {
				threadId,
				cwd,
				input: buildUserTextInput(prompt),
			}),
		);
		const turnId = asString(asRecord(turnResponse?.turn)?.id);
		if (turnId) {
			binding.turnId = turnId;
			callbacks.onNativeIds?.({ threadId, turnId });
		}

		return { threadId, turnId };
	}

	public async steerTask(
		task: TaskRecord,
		instruction: string,
	): Promise<{ deliveryStatus: InstructionDeliveryStatus; reason?: string }> {
		const binding = this.bindingsByTask.get(task.taskId);
		if (!this.client?.isConnected() || !binding) {
			return {
				deliveryStatus: 'unconfirmed',
				reason: 'Codex App Server 连接未就绪，无法实时注入补充指令。',
			};
		}
		if (!binding.turnId) {
			return {
				deliveryStatus: 'queued_next_turn',
				reason: '尚未收到活跃 turnId，补充指令待下一轮发送。',
			};
		}

		try {
			await this.client.request('turn/steer', {
				threadId: binding.threadId,
				expectedTurnId: binding.turnId,
				input: buildUserTextInput(instruction),
			});
			return { deliveryStatus: 'accepted' };
		} catch (error) {
			return {
				deliveryStatus: 'unconfirmed',
				reason: error instanceof Error ? error.message : String(error),
			};
		}
	}

	public async cancelTask(task: TaskRecord): Promise<void> {
		const binding = this.bindingsByTask.get(task.taskId);
		if (!this.client?.isConnected() || !binding?.turnId) {
			throw new Error('无法确认活跃的 Codex 执行轮次。');
		}
		await this.client.request('turn/interrupt', {
			threadId: binding.threadId,
			turnId: binding.turnId,
		});
	}

	public async respondApproval(
		task: TaskRecord,
		approval: TaskApprovalRecord,
		approved: boolean,
	): Promise<void> {
		if (!this.client?.isConnected()) {
			throw new Error('Codex App Server 连接已断开，原审批请求已失效。');
		}
		const binding = this.bindingsByTask.get(task.taskId);
		const permissions = binding?.pendingPermissionGrants.get(approval.backendRequestId);
		if (approval.kind === 'permissions' && !permissions) {
			throw new Error('原权限请求已失效。');
		}
		binding?.pendingPermissionGrants.delete(approval.backendRequestId);
		this.client.respond(approval.backendRequestId, nativeApprovalResponse(approved, permissions));
	}

	public async reconcileTask(task: TaskRecord): Promise<{ status: TaskStatus; summary?: string }> {
		if (!task.native.threadId) {
			return { status: 'pending_reconcile', summary: '缺少原生 threadId，无法向后端核对。' };
		}
		try {
			const client = await this.ensureClient(task.executionWorkspaceRoot ?? task.workspaceRoot);
			const res = asRecord(
				await client.request('thread/read', {
					threadId: task.native.threadId,
					includeTurns: true,
				}),
			);
			const thread = asRecord(res?.thread);
			const turns = Array.isArray(thread?.turns) ? thread.turns : [];
			const targetTurn = turns
				.map((item) => asRecord(item))
				.find((turn) => (task.native.turnId ? turn?.id === task.native.turnId : true));
			const status = asString(targetTurn?.status);
			if (status === 'completed') {
				return { status: 'completed' };
			}
			if (status === 'interrupted') {
				return { status: 'cancelled' };
			}
			if (status === 'failed') {
				return { status: 'failed', summary: asString(asRecord(targetTurn?.error)?.message) };
			}
			return { status: 'pending_reconcile' };
		} catch {
			return { status: 'pending_reconcile' };
		}
	}

	/**
	 * 供单元测试直接注入录制的协议消息，验证事件分发与审批/验证解析逻辑。
	 */
	public handleNotificationForTest(notification: JsonRpcNotification): void {
		this.handleNotification(notification);
	}

	public handleServerRequestForTest(request: JsonRpcRequest): void {
		this.handleServerRequest(request);
	}

	public bindSessionForTest(binding: ActiveSessionBinding): void {
		this.bindingsByThread.set(binding.threadId, binding);
		this.bindingsByTask.set(binding.taskId, binding);
	}

	public dispose(): void {
		this.client?.dispose();
		this.client = undefined;
		this.bindingsByThread.clear();
		this.bindingsByTask.clear();
	}

	private async ensureClient(cwd: string): Promise<CodexAppServerClient> {
		if (this.client?.isConnected()) {
			return this.client;
		}
		const client = new CodexAppServerClient({
			codexBinary: this.codexBinary,
			cwd,
			onNotification: (notification) => this.handleNotification(notification),
			onServerRequest: (request) => this.handleServerRequest(request),
			onClose: (reason) => {
				for (const binding of this.bindingsByTask.values()) {
					binding.callbacks.onDisconnected?.(reason);
				}
				this.bindingsByThread.clear();
				this.bindingsByTask.clear();
				if (this.client === client) {
					this.client = undefined;
				}
			},
		});
		await client.connect();
		this.client = client;
		return client;
	}

	private handleNotification(notification: JsonRpcNotification): void {
		const threadId = extractThreadIdFromParams(notification.params);
		const binding = threadId ? this.bindingsByThread.get(threadId) : undefined;
		if (!binding) {
			return;
		}
		const params = asRecord(notification.params) ?? {};
		const turnId = extractTurnIdFromParams(params);
		if (turnId && !binding.turnId) {
			binding.turnId = turnId;
			binding.callbacks.onNativeIds?.({ threadId: binding.threadId, turnId });
		}

		switch (notification.method) {
			case 'turn/started': {
				const startedTurnId = asString(asRecord(params.turn)?.id) ?? turnId;
				if (startedTurnId) {
					binding.turnId = startedTurnId;
					binding.callbacks.onNativeIds?.({ threadId: binding.threadId, turnId: startedTurnId });
				}
				binding.callbacks.onEvent?.({
					type: 'turn.started',
					summary: `Codex 开始执行（turn=${startedTurnId ?? 'unknown'}）`,
				});
				return;
			}
			case 'turn/diff/updated': {
				const diff = asString(params.diff);
				if (diff !== undefined) {
					binding.callbacks.onDiffUpdated?.(diff);
				}
				return;
			}
			case 'item/agentMessage/delta': {
				const delta = asString(params.delta);
				if (delta) {
					binding.lastAgentMessage = (binding.lastAgentMessage ?? '') + delta;
					binding.callbacks.onAgentMessageDelta?.(delta);
				}
				return;
			}
			case 'item/commandExecution/outputDelta': {
				const itemId = asString(params.itemId);
				const delta = asString(params.delta);
				if (itemId && delta) {
					binding.callbacks.onCommandOutputDelta?.({ id: itemId, delta });
				}
				return;
			}
			case 'item/started': {
				const item = asRecord(params.item);
				const itemType = asString(item?.type);
				const itemId = asString(item?.id) ?? `item_${Date.now()}`;
				if (itemType === 'commandExecution') {
					binding.callbacks.onCommandStarted?.({
						id: itemId,
						command: asString(item?.command) ?? '(unknown command)',
						cwd: asString(item?.cwd) ?? '',
					});
				} else if (itemType === 'fileChange') {
					const paths = extractFileChangePaths(item?.changes);
					if (paths.length > 0) {
						binding.callbacks.onFileTouched?.(paths);
					}
					binding.callbacks.onEvent?.({
						backendEventId: `item.started:${itemId}`,
						type: 'file_change.started',
						summary: `正在修改文件：${paths.join(', ') || '工作区文件'}`,
					});
				}
				return;
			}
			case 'item/completed': {
				const item = asRecord(params.item);
				const itemType = asString(item?.type);
				const itemId = asString(item?.id) ?? `item_${Date.now()}`;
				if (itemType === 'agentMessage') {
					const text = asString(item?.text);
					if (text) {
						binding.lastAgentMessage = text;
						binding.callbacks.onAgentMessageComplete?.(text);
					}
				} else if (itemType === 'commandExecution') {
					const exitCode = asNumber(item?.exitCode) ?? null;
					const rawStatus = asString(item?.status);
					const status: 'passed' | 'failed' | 'interrupted' =
						rawStatus === 'declined' || rawStatus === 'interrupted'
							? 'interrupted'
							: exitCode === 0
								? 'passed'
								: 'failed';
					binding.callbacks.onCommandCompleted?.({
						id: itemId,
						command: asString(item?.command) ?? '(unknown command)',
						cwd: asString(item?.cwd) ?? '',
						exitCode,
						status,
						output: asString(item?.aggregatedOutput) ?? '',
					});
				} else if (itemType === 'fileChange') {
					const paths = extractFileChangePaths(item?.changes);
					if (paths.length > 0) {
						binding.callbacks.onFileTouched?.(paths);
					}
					binding.callbacks.onEvent?.({
						backendEventId: `item.completed:${itemId}`,
						type: 'file_change.completed',
						summary: `文件改动完成：${paths.join(', ') || '工作区文件'}`,
					});
				}
				return;
			}
			case 'serverRequest/resolved': {
				const requestId = params.requestId;
				if (typeof requestId === 'string' || typeof requestId === 'number') {
					binding.pendingPermissionGrants.delete(requestId);
					binding.callbacks.onApprovalResolved?.(requestId);
				}
				return;
			}
			case 'turn/completed': {
				const turn = asRecord(params.turn);
				const rawStatus = asString(turn?.status);
				const errorText = asString(asRecord(turn?.error)?.message);
				const errorMessage = errorText ? nativeModelError(errorText) : undefined;
				const status: 'completed' | 'failed' | 'cancelled' =
					rawStatus === 'interrupted'
						? 'cancelled'
						: rawStatus === 'failed'
							? 'failed'
							: 'completed';
				binding.callbacks.onTurnCompleted?.({
					status,
					error: errorMessage,
					finalText: binding.lastAgentMessage,
				});
				this.unbindTask(binding.taskId);
				return;
			}
			case 'error': {
				const message =
					asString(asRecord(params.error)?.message) ?? asString(params.message) ?? 'Codex 执行出错';
				binding.callbacks.onEvent?.({
					type: 'executor.error',
					summary: message,
				});
				return;
			}
			default:
				return;
		}
	}

	private handleServerRequest(request: JsonRpcRequest): void {
		const threadId = extractThreadIdFromParams(request.params);
		const binding = threadId ? this.bindingsByThread.get(threadId) : undefined;
		const params = asRecord(request.params) ?? {};

		if (!binding) {
			this.client?.respondError(request.id, -32000, 'No active CodeWiz task bound to thread');
			return;
		}

		const approval = readNativeApproval(request.method, params);
		if (approval) {
			const permissions = 'permissions' in approval ? approval.permissions : undefined;
			if (!binding.canRequestApproval || !binding.callbacks.onApprovalRequested) {
				this.client?.respond(request.id, nativeApprovalResponse(false, permissions));
				return;
			}
			if (permissions) binding.pendingPermissionGrants.set(request.id, permissions);
			binding.callbacks.onApprovalRequested({
				backendRequestId: request.id,
				kind: approval.kind,
				summary: approval.summary,
				command: 'command' in approval ? approval.command : undefined,
				cwd: approval.cwd,
				target: approval.target,
			});
			return;
		}

		// 未知服务端请求默认安全拒绝，避免挂起协议。
		this.client?.respondError(request.id, -32601, `Unsupported server request: ${request.method}`);
	}

	private unbindTask(taskId: string): void {
		const binding = this.bindingsByTask.get(taskId);
		if (!binding) {
			return;
		}
		this.bindingsByTask.delete(taskId);
		this.bindingsByThread.delete(binding.threadId);
	}
}

function extractFileChangePaths(changes: unknown): string[] {
	if (!Array.isArray(changes)) {
		return [];
	}
	const paths: string[] = [];
	for (const entry of changes) {
		const rec = asRecord(entry);
		const p = asString(rec?.path);
		if (p) {
			paths.push(p);
		}
	}
	return paths;
}
