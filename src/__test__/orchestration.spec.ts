import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { TaskBackend } from '../shared/agent-routing.js';
import { TaskManager } from '../agent/tasks/manager.js';
import type { TaskExecutor, TaskExecutorCallbacks, TaskRecord } from '../agent/tasks/types.js';

const execFileAsync = promisify(execFile);

class ControllableExecutor implements TaskExecutor {
	public readonly started: Array<{ task: TaskRecord; callbacks: TaskExecutorCallbacks }> = [];

	public constructor(
		public readonly id: TaskBackend,
		private readonly onStart?: (
			task: TaskRecord,
			callbacks: TaskExecutorCallbacks,
		) => Promise<void> | void,
	) {}

	public async checkAvailability() {
		return { available: true, version: 'test-1.0' };
	}

	public async startTask(task: TaskRecord, _prompt: string, callbacks: TaskExecutorCallbacks) {
		this.started.push({ task, callbacks });
		callbacks.onNativeIds?.({ threadId: `thr_${task.taskId}`, turnId: `turn_${task.taskId}` });
		if (this.onStart) {
			void Promise.resolve(this.onStart(task, callbacks));
		}
		return { threadId: `thr_${task.taskId}`, turnId: `turn_${task.taskId}` };
	}

	public async steerTask() {
		return { deliveryStatus: 'accepted' as const };
	}

	public async cancelTask() {
		return;
	}

	public async respondApproval() {
		return;
	}

	public dispose() {
		return;
	}
}

async function createTempGitRepo(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codewiz-orch-'));
	await execFileAsync('git', ['init'], { cwd: dir });
	await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
	await execFileAsync('git', ['config', 'user.email', 'test@local'], { cwd: dir });
	await fs.writeFile(path.join(dir, 'README.md'), 'hello\n', 'utf8');
	await execFileAsync('git', ['add', '-A'], { cwd: dir });
	await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir });
	return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) {
			throw new Error('Timed out waiting for condition');
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

describe('multi-agent orchestration (read/write lock, worktree, DAG, auto-review)', () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		while (tempDirs.length) {
			const dir = tempDirs.pop();
			if (dir) {
				await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
			}
		}
	});

	it('allows concurrent read-only tasks while a write task is active, but blocks a second non-isolated write', async () => {
		const repo = await createTempGitRepo();
		tempDirs.push(repo);
		const codex = new ControllableExecutor('codex');
		const pi = new ControllableExecutor('pi');
		const manager = new TaskManager({ executor: codex, additionalExecutors: [pi] });

		const writeRes = await manager.startTask({
			workspaceRoot: repo,
			conversationId: 'c1',
			originMessageId: 'm1',
			dispatchKey: 'w1',
			backend: 'codex',
			brief: { goal: 'edit file', scope: [], constraints: [], acceptance: [], contextRefs: [] },
		});
		await waitFor(() => codex.started.length === 1);

		// 只读任务可以并发启动，不被写锁阻塞
		const readRes = await manager.startTask({
			workspaceRoot: repo,
			conversationId: 'c1',
			originMessageId: 'm1',
			dispatchKey: 'r1',
			backend: 'pi',
			readonly: true,
			brief: { goal: 'inspect repo', scope: [], constraints: [], acceptance: [], contextRefs: [] },
		});
		await waitFor(() => pi.started.length === 1);
		expect(readRes.task.readonly).toBe(true);

		// 第二个非隔离写任务仍被阻塞
		await expect(
			manager.startTask({
				workspaceRoot: repo,
				conversationId: 'c1',
				originMessageId: 'm1',
				dispatchKey: 'w2',
				backend: 'codex',
				brief: {
					goal: 'second write',
					scope: [],
					constraints: [],
					acceptance: [],
					contextRefs: [],
				},
			}),
		).rejects.toThrow(/已有活跃任务/);

		codex.started[0].callbacks.onTurnCompleted?.({ status: 'completed', finalText: 'done' });
		pi.started[0].callbacks.onTurnCompleted?.({ status: 'completed', finalText: 'done' });
		await waitFor(() => manager.getTask(writeRes.task.taskId)?.status === 'completed');
	});

	it('runs parallel write tasks in isolated git worktrees and merges both back cleanly', async () => {
		const repo = await createTempGitRepo();
		tempDirs.push(repo);

		const codex = new ControllableExecutor('codex', async (task, callbacks) => {
			const execRoot = task.executionWorkspaceRoot ?? task.workspaceRoot;
			await fs.writeFile(path.join(execRoot, 'from-codex.txt'), 'codex content\n', 'utf8');
			callbacks.onFileTouched?.(['from-codex.txt']);
			callbacks.onCommandCompleted?.({
				id: 'cmd1',
				command: 'pnpm test',
				cwd: execRoot,
				exitCode: 0,
				status: 'passed',
				output: 'ok',
			});
			callbacks.onTurnCompleted?.({ status: 'completed', finalText: 'created from-codex.txt' });
		});

		const pi = new ControllableExecutor('pi', async (task, callbacks) => {
			const execRoot = task.executionWorkspaceRoot ?? task.workspaceRoot;
			await fs.writeFile(path.join(execRoot, 'from-pi.txt'), 'pi content\n', 'utf8');
			callbacks.onFileTouched?.(['from-pi.txt']);
			callbacks.onCommandCompleted?.({
				id: 'cmd2',
				command: 'pnpm test',
				cwd: execRoot,
				exitCode: 0,
				status: 'passed',
				output: 'ok',
			});
			callbacks.onTurnCompleted?.({ status: 'completed', finalText: 'created from-pi.txt' });
		});

		const manager = new TaskManager({ executor: codex, additionalExecutors: [pi] });
		const [t1, t2] = await Promise.all([
			manager.startTask({
				workspaceRoot: repo,
				conversationId: 'c1',
				originMessageId: 'm1',
				dispatchKey: 'iso-1',
				backend: 'codex',
				isolateWorktree: true,
				brief: {
					goal: 'write codex file',
					scope: [],
					constraints: [],
					acceptance: [],
					contextRefs: [],
				},
			}),
			manager.startTask({
				workspaceRoot: repo,
				conversationId: 'c1',
				originMessageId: 'm1',
				dispatchKey: 'iso-2',
				backend: 'pi',
				isolateWorktree: true,
				brief: {
					goal: 'write pi file',
					scope: [],
					constraints: [],
					acceptance: [],
					contextRefs: [],
				},
			}),
		]);

		await waitFor(
			() =>
				manager.getTask(t1.task.taskId)?.status === 'completed' &&
				manager.getTask(t2.task.taskId)?.status === 'completed',
		);

		expect(manager.getTask(t1.task.taskId)?.worktree?.status).toBe('active');
		expect(manager.getTask(t2.task.taskId)?.worktree?.status).toBe('active');

		const merge1 = await manager.mergeWorktree(t1.task.taskId);
		const merge2 = await manager.mergeWorktree(t2.task.taskId);
		expect(merge1.ok).toBe(true);
		expect(merge2.ok).toBe(true);
		expect(await fs.readFile(path.join(repo, 'from-codex.txt'), 'utf8')).toBe('codex content\n');
		expect(await fs.readFile(path.join(repo, 'from-pi.txt'), 'utf8')).toBe('pi content\n');
		expect(manager.getTask(t1.task.taskId)?.worktree?.status).toBe('merged');
		expect(manager.getTask(t2.task.taskId)?.worktree?.status).toBe('merged');
	});

	it('schedules DAG batch dependencies, triggers auto cross-model review, and computes traffic-light summary', async () => {
		const repo = await createTempGitRepo();
		tempDirs.push(repo);

		const codex = new ControllableExecutor('codex');
		const pi = new ControllableExecutor('pi', (_task, callbacks) => {
			callbacks.onTurnCompleted?.({ status: 'completed', finalText: 'review passed' });
		});
		const manager = new TaskManager({ executor: codex, additionalExecutors: [pi] });

		const batch = await manager.startBatch({
			workspaceRoot: repo,
			conversationId: 'c1',
			originMessageId: 'm1',
			batchKey: 'b1',
			isolateParallelWrites: false,
			tasks: [
				{
					key: 'stepA',
					backend: 'codex',
					readonly: true,
					autoReview: true,
					brief: { goal: 'analyze A', scope: [], constraints: [], acceptance: [], contextRefs: [] },
				},
				{
					key: 'stepB',
					backend: 'codex',
					readonly: true,
					dependsOnKeys: ['stepA'],
					brief: {
						goal: 'analyze B after A',
						scope: [],
						constraints: [],
						acceptance: [],
						contextRefs: [],
					},
				},
			],
		});

		const taskAId = batch.keyToTaskId.stepA;
		const taskBId = batch.keyToTaskId.stepB;
		expect(manager.getTask(taskBId)?.status).toBe('queued');
		await waitFor(() => codex.started.length === 1 && codex.started[0].task.taskId === taskAId);

		// 完成 A -> 应自动触发异构评审 (pi) 并解锁 B
		codex.started[0].callbacks.onTurnCompleted?.({ status: 'completed', finalText: 'A finished' });
		await waitFor(() => codex.started.length === 2 && codex.started[1].task.taskId === taskBId);
		await waitFor(() => Boolean(manager.getTask(taskAId)?.reviewTaskId));
		const reviewId = manager.getTask(taskAId)!.reviewTaskId!;
		await waitFor(() => manager.getTask(reviewId)?.status === 'completed');
		expect(manager.getTask(reviewId)?.backend).toBe('pi');

		// 完成 B
		codex.started[1].callbacks.onTurnCompleted?.({ status: 'completed', finalText: 'B finished' });
		await waitFor(() => manager.getTask(taskBId)?.status === 'completed');

		const summary = manager.getBatchSummary(batch.batchId);
		expect(summary.total).toBe(2);
		expect(summary.green).toBe(2);
		expect(summary.red).toBe(0);
	});

	it('rejects cyclic DAG dependencies', async () => {
		const repo = await createTempGitRepo();
		tempDirs.push(repo);
		const manager = new TaskManager({ executor: new ControllableExecutor('codex') });

		await expect(
			manager.startBatch({
				workspaceRoot: repo,
				conversationId: 'c1',
				originMessageId: 'm1',
				batchKey: 'cycle',
				tasks: [
					{
						key: 'a',
						readonly: true,
						dependsOnKeys: ['b'],
						brief: { goal: 'A', scope: [], constraints: [], acceptance: [], contextRefs: [] },
					},
					{
						key: 'b',
						readonly: true,
						dependsOnKeys: ['a'],
						brief: { goal: 'B', scope: [], constraints: [], acceptance: [], contextRefs: [] },
					},
				],
			}),
		).rejects.toThrow(/循环/);
	});
});
