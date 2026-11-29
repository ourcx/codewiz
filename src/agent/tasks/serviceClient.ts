import { resolve } from 'node:path';
import type { StartTaskInput, StartTaskResult, TaskManager } from './manager.js';
import type { TaskRecord } from './types.js';

type TaskServiceMethods = Pick<
	TaskManager,
	| 'init'
	| 'dispose'
	| 'getTask'
	| 'listTasks'
	| 'startTask'
	| 'startReview'
	| 'readTaskDiff'
	| 'readVerification'
	| 'appendInstruction'
	| 'cancelTask'
	| 'respondApproval'
	| 'reconcileTask'
	| 'getActiveWriteTaskForWorkspace'
>;
export type SidebarTaskService = Omit<TaskServiceMethods, 'readVerification'> & {
	readVerification(
		...args: Parameters<TaskManager['readVerification']>
	):
		| ReturnType<TaskManager['readVerification']>
		| Promise<ReturnType<TaskManager['readVerification']>>;
};

export class TaskServiceClient implements SidebarTaskService {
	private tasks: TaskRecord[] = [];
	private serialized = '';
	private timer?: ReturnType<typeof setInterval>;
	private refreshing?: Promise<void>;

	public constructor(
		private readonly port: number,
		private readonly token: string,
		private readonly workspaceRoot: string,
		private readonly onChange: () => void,
	) {}

	public async init(): Promise<void> {
		this.timer ??= setInterval(() => {
			void this.refresh().catch(() => undefined);
		}, 1_500);
		await this.refresh();
	}

	public dispose(): void {
		clearInterval(this.timer);
	}

	public listTasks(): TaskRecord[] {
		return this.tasks;
	}

	public getTask(taskId: string): TaskRecord | undefined {
		return this.tasks.find((task) => task.taskId === taskId);
	}

	public async getActiveWriteTaskForWorkspace(
		workspaceRoot: string,
	): Promise<TaskRecord | undefined> {
		await this.refresh();
		return this.tasks.find(
			(task) =>
				this.sameWorkspace(workspaceRoot, task.workspaceRoot) &&
				!['completed', 'failed', 'cancelled'].includes(task.status),
		);
	}

	public async startTask(input: StartTaskInput): Promise<StartTaskResult> {
		if (!this.sameWorkspace(input.workspaceRoot, this.workspaceRoot)) {
			throw new Error('此工作区未连接到配置的任务服务。');
		}
		await this.refresh();
		return this.request<StartTaskResult>('/v1/tasks', input);
	}

	public startReview(taskId: string): Promise<StartTaskResult> {
		return this.request(this.taskPath(taskId, 'review'), {});
	}

	public readTaskDiff(taskId: string, filePath?: string, offset = 0, limit = 12_000) {
		const query = new URLSearchParams({ offset: String(offset), limit: String(limit) });
		if (filePath) {
			query.set('file', filePath);
		}
		return this.request<Awaited<ReturnType<TaskManager['readTaskDiff']>>>(
			`${this.taskPath(taskId, 'diff')}?${query}`,
		);
	}

	public readVerification(taskId: string, verificationId?: string) {
		const query = verificationId ? `?id=${encodeURIComponent(verificationId)}` : '';
		return this.request<ReturnType<TaskManager['readVerification']>>(
			`${this.taskPath(taskId, 'verification')}${query}`,
		);
	}

	public appendInstruction(taskId: string, text: string, originMessageId?: string) {
		return this.request<Awaited<ReturnType<TaskManager['appendInstruction']>>>(
			this.taskPath(taskId, 'instruction'),
			{ text, originMessageId },
		);
	}

	public async cancelTask(taskId: string): Promise<void> {
		await this.request(this.taskPath(taskId, 'cancel'), {});
	}

	public async respondApproval(
		taskId: string,
		approvalId: string,
		approved: boolean,
	): Promise<void> {
		await this.request(this.taskPath(taskId, 'approval'), { approvalId, approved });
	}

	public reconcileTask(taskId: string) {
		return this.request<Awaited<ReturnType<TaskManager['reconcileTask']>>>(
			this.taskPath(taskId, 'reconcile'),
			{},
		);
	}

	private sameWorkspace(a: string, b: string): boolean {
		return resolve(a) === resolve(b);
	}

	private refresh(): Promise<void> {
		this.refreshing ??= this.load().finally(() => {
			this.refreshing = undefined;
		});
		return this.refreshing;
	}

	private async load(): Promise<void> {
		const state = await this.request<{ workspaceRoot: string; tasks: TaskRecord[] }>('/v1/tasks');
		if (!this.sameWorkspace(state.workspaceRoot, this.workspaceRoot)) {
			throw new Error('任务服务的项目目录与当前 VS Code 工作区不一致。');
		}
		const serialized = JSON.stringify(state.tasks);
		if (serialized !== this.serialized) {
			this.serialized = serialized;
			this.tasks = state.tasks;
			this.onChange();
		}
	}

	private taskPath(taskId: string, action: string): string {
		return `/v1/tasks/${encodeURIComponent(taskId)}/${action}`;
	}

	private async request<T>(url: string, body?: object): Promise<T> {
		const response = await fetch(`http://127.0.0.1:${this.port}${url}`, {
			method: body ? 'POST' : 'GET',
			headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
			body: body ? JSON.stringify(body) : undefined,
			signal: AbortSignal.timeout(10_000),
		});
		const data = await response.json();
		if (!response.ok) {
			throw new Error(data.error ?? `任务服务请求失败（${response.status}）。`);
		}
		return data as T;
	}
}
