import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { makeTaskControlTools } from '../agent/tasks/tools.js';
import { createTaskServer } from '../agent/tasks/service.js';
import { TaskServiceClient } from '../agent/tasks/serviceClient.js';
import { captureTaskBaseline, collectTaskDiff } from '../agent/tasks/evidence.js';
import { CodexTaskExecutor } from '../agent/executors/codex/index.js';
import {
	TaskManager,
	type ExecutorAvailability,
	type InstructionDeliveryStatus,
	type TaskApprovalRecord,
	type TaskExecutor,
	type TaskExecutorCallbacks,
	type TaskRecord,
} from '../agent/tasks/index.js';

class MockCodexExecutor implements TaskExecutor {
	public readonly id = 'codex' as const;
	public startCalls = 0;
	public lastCallbacks?: TaskExecutorCallbacks;
	public approvalDecisions: Array<{ approvalId: string; approved: boolean }> = [];
	public steeredInstructions: string[] = [];
	public availability: ExecutorAvailability = { available: true, version: '0.156.1' };

	public async checkAvailability(): Promise<ExecutorAvailability> {
		return this.availability;
	}

	public async startTask(
		_task: TaskRecord,
		_prompt: string,
		callbacks: TaskExecutorCallbacks,
	): Promise<{ threadId?: string; turnId?: string }> {
		this.startCalls += 1;
		this.lastCallbacks = callbacks;
		callbacks.onNativeIds?.({ threadId: 'thr_1', turnId: 'turn_1' });
		return { threadId: 'thr_1', turnId: 'turn_1' };
	}

	public async steerTask(
		_task: TaskRecord,
		instruction: string,
	): Promise<{ deliveryStatus: InstructionDeliveryStatus; reason?: string }> {
		this.steeredInstructions.push(instruction);
		return { deliveryStatus: 'accepted' };
	}

	public async cancelTask(): Promise<void> {
		this.lastCallbacks?.onTurnCompleted?.({ status: 'cancelled' });
	}

	public async respondApproval(
		_task: TaskRecord,
		approval: TaskApprovalRecord,
		approved: boolean,
	): Promise<void> {
		this.approvalDecisions.push({ approvalId: approval.id, approved });
	}

	public dispose(): void {
		// no-op
	}
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codewiz-tasks-'));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) {
			throw new Error('waitUntil timed out');
		}
		await new Promise((resolve) => setTimeout(resolve, 15));
	}
}

describe('TaskManager', () => {
	it.each([
		{ assistant: 'gemini', execution: 'auto', requested: undefined, backend: 'codex' },
		{ assistant: 'codex', execution: 'auto', requested: undefined, backend: 'gemini' },
		{ assistant: 'codex', execution: 'traex', requested: 'gemini', backend: 'traex' },
		{ assistant: 'codex', execution: 'self', requested: 'gemini', backend: 'codex' },
		{ assistant: 'gemini', execution: 'self', requested: 'codex', backend: undefined },
		{ assistant: 'traex', execution: 'self', requested: 'codex', backend: 'traex' },
	] as const)(
		'routes $assistant with $execution to $backend',
		async ({ assistant, execution, requested, backend }) => {
			const workspaceRoot = await makeTempDir();
			const codex = new MockCodexExecutor();
			const gemini = new MockCodexExecutor();
			const traex = new MockCodexExecutor();
			const manager = new TaskManager({
				executor: codex,
				additionalExecutors: [
					Object.assign(gemini, { id: 'gemini' as const }) as TaskExecutor,
					Object.assign(traex, { id: 'traex' as const }) as TaskExecutor,
				],
			});
			const [dispatch] = makeTaskControlTools({
				taskManager: manager,
				getWorkspaceRoot: () => workspaceRoot,
				getConversationId: () => 'route-test',
				getOriginMessageId: () => 'route-message',
			});
			await dispatch.handler(
				{ goal: 'verify routing', backend: requested },
				{
					signal: new AbortController().signal,
					metadata: {
						assistant,
						execution,
						assistantModel: 'assistant-model',
						executionModel: 'execution-model',
						defaultModels: { codex: 'default-codex', gemini: 'default-gemini' },
					},
				},
			);
			if (!backend) {
				expect(manager.listTasks()).toHaveLength(0);
				return;
			}
			const selected = { codex, gemini, traex }[backend];
			const [task] = manager.listTasks();
			expect(task.backend).toBe(backend);
			expect(task.model).toBe(
				execution === 'self'
					? 'assistant-model'
					: execution === 'auto'
						? `default-${backend}`
						: 'execution-model',
			);
			await waitUntil(() => selected.startCalls === 1);
			selected.lastCallbacks?.onTurnCompleted?.({ status: 'completed' });
			await waitUntil(() => task.status === 'completed');
		},
	);
	it('deduplicates concurrent requests from the task service and carries evidence into a new review', async () => {
		const workspaceRoot = await makeTempDir();
		const executor = new MockCodexExecutor();
		const traex = Object.assign(new MockCodexExecutor(), { id: 'traex' as const });
		const manager = new TaskManager({ executor, additionalExecutors: [traex] });
		const token = 'test-token-used-only-for-local-task-service';
		const server = createTaskServer(manager, workspaceRoot, token);
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const address = server.address();
		if (!address || typeof address === 'string') {
			throw new Error('Expected a TCP address');
		}
		const sidebar = new TaskServiceClient(address.port, token, workspaceRoot, () => {});
		const brief = {
			goal: '实现方案二',
			scope: [],
			constraints: ['保留兼容性'],
			acceptance: ['运行验证命令'],
			contextRefs: [
				{
					kind: 'selection' as const,
					label: '原始选区',
					snapshot: '未保存的代码',
					dirtyEditorSnapshot: true,
				},
			],
		};
		const request = {
			workspaceRoot,
			conversationId: 'conversation',
			originMessageId: 'message',
			dispatchKey: 'same-dispatch',
			brief,
		};

		try {
			const url = `http://127.0.0.1:${address.port}/v1/tasks`;
			expect((await fetch(url)).status).toBe(401);
			const [local, remote] = await Promise.all([
				sidebar.startTask(request),
				fetch(url, {
					method: 'POST',
					headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
					body: JSON.stringify(request),
				}).then((response) => response.json()),
			]);
			expect(remote.task.taskId).toBe(local.task.taskId);
			await waitUntil(() => executor.startCalls === 1);
			sidebar.dispose();
			executor.lastCallbacks?.onTurnCompleted?.({ status: 'completed', finalText: 'done' });
			await waitUntil(() => manager.getTask(local.task.taskId)?.status === 'completed');
			const followUp = await manager.startTask({
				...request,
				dispatchKey: 'follow-up',
				continueFromTaskId: local.task.taskId,
				brief: { ...brief, constraints: [] },
			});
			expect(followUp.task.brief.constraints).toEqual(brief.constraints);
			expect(
				followUp.task.brief.contextRefs.some(({ label }) => label.includes(local.task.taskId)),
			).toBe(true);
			await waitUntil(() => executor.startCalls === 2);
			executor.lastCallbacks?.onTurnCompleted?.({ status: 'completed' });
			await waitUntil(() => manager.getTask(followUp.task.taskId)?.status === 'completed');
			const review = await sidebar.startReview(local.task.taskId);
			expect(review.task.reviewOf).toBe(local.task.taskId);
			expect(review.task.brief.acceptance).toEqual(brief.acceptance);
			await waitUntil(() => executor.startCalls === 3);
			executor.lastCallbacks?.onTurnCompleted?.({ status: 'completed' });
			await waitUntil(() => manager.getTask(review.task.taskId)?.status === 'completed');
			const crossReview = await sidebar.startReview(local.task.taskId, 'traex');
			expect(crossReview.task).toMatchObject({
				backend: 'traex',
				reviewOf: local.task.taskId,
				originMessageId: request.originMessageId,
			});
			expect(crossReview.task.brief.contextRefs).toContainEqual(brief.contextRefs[0]);
			await waitUntil(() => traex.startCalls === 1);
			traex.lastCallbacks?.onTurnCompleted?.({ status: 'completed', finalText: '只读确认' });
			await waitUntil(() => manager.getTask(crossReview.task.taskId)?.status === 'completed');
		} finally {
			sidebar.dispose();
			server.close();
			await once(server, 'close');
		}
	});

	it('waits for native startup before interrupting a task cancelled during launch', async () => {
		const executor = new MockCodexExecutor();
		const originalStart = executor.startTask.bind(executor);
		let entered = false;
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		executor.startTask = async (...args) => {
			entered = true;
			await gate;
			return originalStart(...args);
		};
		const manager = new TaskManager({ executor });
		const { task } = await manager.startTask({
			workspaceRoot: await makeTempDir(),
			conversationId: 'c',
			originMessageId: 'm',
			dispatchKey: 'cancel-start',
			brief: { goal: 'test', scope: [], constraints: [], acceptance: [], contextRefs: [] },
		});
		await waitUntil(() => entered);
		await manager.cancelTask(task.taskId);
		expect(task.status).toBe('cancelling');
		release();
		await waitUntil(() => task.status === 'cancelled');
		expect(executor.startCalls).toBe(1);
	});

	it('builds a task diff against the starting worktree without carrying unrelated dirty files', async () => {
		const workspaceRoot = await makeTempDir();
		const git = (...args: string[]) => execFileSync('git', args, { cwd: workspaceRoot });
		git('init', '-q');
		await fs.writeFile(path.join(workspaceRoot, 'untouched.txt'), 'initial\n');
		await fs.writeFile(path.join(workspaceRoot, 'edited.txt'), 'initial\n');
		git('add', '.');
		git(
			'-c',
			'user.name=Review',
			'-c',
			'user.email=review@example.invalid',
			'commit',
			'-qm',
			'initial',
		);
		await fs.writeFile(path.join(workspaceRoot, 'untouched.txt'), 'unrelated user edit\n');
		await fs.writeFile(path.join(workspaceRoot, 'edited.txt'), 'user baseline\n');
		const baseline = await captureTaskBaseline(workspaceRoot);
		await fs.appendFile(path.join(workspaceRoot, 'edited.txt'), 'worker change\n');
		await fs.writeFile(path.join(workspaceRoot, 'new.txt'), 'new file\n');
		const result = await collectTaskDiff({
			workspaceRoot,
			baseline,
			touchedFiles: ['edited.txt', 'new.txt'],
		});
		expect(result.changedFiles.map((file) => file.path)).toEqual(['edited.txt', 'new.txt']);
		expect(result.diffText).toContain('+worker change');
		expect(result.diffText).not.toContain('+user baseline');
		expect(result.diffText).not.toContain('unrelated user edit');
		expect(git('diff', '--cached').toString()).toBe('');
	});

	it('deduplicates repeated dispatchKey and blocks concurrent write tasks in the same workspace', async () => {
		const workspace = await makeTempDir();
		const executor = new MockCodexExecutor();
		// 这个用例只验证内存中的派工互斥，持久化和恢复由独立用例覆盖。
		const manager = new TaskManager({ executor });

		const first = await manager.startTask({
			workspaceRoot: workspace,
			conversationId: 'conv_1',
			originMessageId: 'msg_1',
			dispatchKey: 'msg_1:abc',
			brief: {
				goal: '实现方案二并补测试',
				constraints: ['保留暂存区行为'],
				acceptance: ['vitest 通过'],
				scope: ['src/agent/checkpoint/'],
				contextRefs: [],
			},
		});

		const duplicate = await manager.startTask({
			workspaceRoot: workspace,
			conversationId: 'conv_1',
			originMessageId: 'msg_1',
			dispatchKey: 'msg_1:abc',
			brief: {
				goal: '实现方案二并补测试',
				constraints: [],
				acceptance: [],
				scope: [],
				contextRefs: [],
			},
		});

		expect(duplicate.deduplicated).toBe(true);
		expect(duplicate.task.taskId).toBe(first.task.taskId);

		// 等待异步 baseline 采集与 launch 完成
		await waitUntil(() => executor.startCalls === 1);
		expect(executor.startCalls).toBe(1);

		await expect(
			manager.startTask({
				workspaceRoot: workspace,
				conversationId: 'conv_1',
				originMessageId: 'msg_2',
				dispatchKey: 'msg_2:def',
				brief: {
					goal: '第二个并发写任务',
					constraints: [],
					acceptance: [],
					scope: [],
					contextRefs: [],
				},
			}),
		).rejects.toThrow(/已有活跃任务/);
	});

	it('marks unverified claim when executor states tests passed without real command records', async () => {
		const workspace = await makeTempDir();
		const storage = await makeTempDir();
		const executor = new MockCodexExecutor();
		const manager = new TaskManager({ executor, storageDir: storage });

		const { task } = await manager.startTask({
			workspaceRoot: workspace,
			conversationId: 'conv_1',
			originMessageId: 'msg_1',
			dispatchKey: 'msg_1:claim',
			brief: {
				goal: '修改回退逻辑',
				constraints: [],
				acceptance: ['单测通过'],
				scope: [],
				contextRefs: [],
			},
		});
		await waitUntil(() => Boolean(executor.lastCallbacks));

		executor.lastCallbacks?.onTurnCompleted?.({
			status: 'completed',
			finalText: '所有修改已完成，测试通过！',
		});
		await waitUntil(() => manager.getTask(task.taskId)?.status === 'completed');

		const verification = manager.readVerification(task.taskId);
		expect(verification.verifications).toHaveLength(0);
		expect(verification.unverifiedNotes.some((n) => n.includes('未核实'))).toBe(true);
	});

	it('handles approval flow, steering instructions, and host restart recovery to pending_reconcile', async () => {
		const workspace = await makeTempDir();
		const storage = await makeTempDir();
		const executor = new MockCodexExecutor();
		const manager = new TaskManager({ executor, storageDir: storage });

		const { task } = await manager.startTask({
			workspaceRoot: workspace,
			conversationId: 'conv_1',
			originMessageId: 'msg_1',
			dispatchKey: 'msg_1:flow',
			brief: {
				goal: '重构上下文组装',
				constraints: [],
				acceptance: [],
				scope: [],
				contextRefs: [],
			},
		});
		await waitUntil(() => Boolean(executor.lastCallbacks));

		executor.lastCallbacks?.onApprovalRequested?.({
			backendRequestId: 99,
			kind: 'command',
			summary: '运行 pnpm test',
			command: 'pnpm test',
		});
		expect(manager.getTask(task.taskId)?.status).toBe('awaiting_approval');

		const approvalId = manager.getTask(task.taskId)!.pendingApprovals[0].id;
		await manager.respondApproval(task.taskId, approvalId, true);
		expect(executor.approvalDecisions).toEqual([{ approvalId, approved: true }]);
		expect(manager.getTask(task.taskId)?.status).toBe('running');

		const inst = await manager.appendInstruction(task.taskId, '同时覆盖回退前再次编辑的场景');
		expect(inst.deliveryStatus).toBe('accepted');
		expect(executor.steeredInstructions).toEqual(['同时覆盖回退前再次编辑的场景']);

		// 模拟宿主重启：从持久化存储重建 TaskManager，运行中任务必须进入 pending_reconcile。
		const restartedManager = new TaskManager({
			executor: new MockCodexExecutor(),
			storageDir: storage,
		});
		await restartedManager.init();
		const recovered = restartedManager.getTask(task.taskId);
		expect(recovered?.status).toBe('pending_reconcile');
		expect(restartedManager.hasActiveWriteTaskSync(workspace)?.taskId).toBe(task.taskId);
	});
});

describe('CodexTaskExecutor protocol routing', () => {
	it('routes recorded App Server notifications and approval requests accurately', () => {
		const executor = new CodexTaskExecutor({
			approvalPolicy: 'on-request',
			sandboxMode: 'workspace-write',
		});
		const events: string[] = [];
		const touched: string[] = [];
		const approvals: Array<{ kind: string; summary: string }> = [];
		const commands: Array<{ command: string; exitCode: number | null; status: string }> = [];
		let completedStatus = '';

		executor.bindSessionForTest({
			canRequestApproval: true,
			pendingPermissionGrants: new Map(),
			taskId: 'task_1',
			threadId: 'thr_demo',
			callbacks: {
				onEvent: (ev) => events.push(ev.type),
				onFileTouched: (files) => touched.push(...files),
				onApprovalRequested: (a) => approvals.push({ kind: a.kind, summary: a.summary }),
				onCommandCompleted: (c) =>
					commands.push({ command: c.command, exitCode: c.exitCode, status: c.status }),
				onTurnCompleted: (r) => {
					completedStatus = r.status;
				},
			},
		});

		executor.handleNotificationForTest({
			method: 'turn/started',
			params: { threadId: 'thr_demo', turn: { id: 'turn_demo' } },
		});
		executor.handleServerRequestForTest({
			id: 7,
			method: 'item/commandExecution/requestApproval',
			params: { threadId: 'thr_demo', command: 'pnpm vitest run', cwd: '/repo' },
		});
		executor.handleNotificationForTest({
			method: 'item/completed',
			params: {
				threadId: 'thr_demo',
				turnId: 'turn_demo',
				item: {
					type: 'fileChange',
					id: 'fc_1',
					changes: [{ path: 'src/extension.ts' }],
					status: 'completed',
				},
			},
		});
		executor.handleNotificationForTest({
			method: 'item/completed',
			params: {
				threadId: 'thr_demo',
				turnId: 'turn_demo',
				item: {
					type: 'commandExecution',
					id: 'cmd_1',
					command: 'pnpm vitest run',
					cwd: '/repo',
					exitCode: 0,
					status: 'completed',
					aggregatedOutput: '37 passed',
				},
			},
		});
		executor.handleNotificationForTest({
			method: 'turn/completed',
			params: {
				threadId: 'thr_demo',
				turn: { id: 'turn_demo', status: 'completed' },
			},
		});

		expect(events).toContain('turn.started');
		expect(approvals).toHaveLength(1);
		expect(approvals[0].kind).toBe('command');
		expect(touched).toEqual(['src/extension.ts']);
		expect(commands).toEqual([{ command: 'pnpm vitest run', exitCode: 0, status: 'passed' }]);
		expect(completedStatus).toBe('completed');
	});
});
