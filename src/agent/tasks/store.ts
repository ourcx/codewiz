import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import type { TaskRecord } from './types.js';

interface PersistedTaskState {
	version: 1;
	updatedAt: number;
	tasks: TaskRecord[];
}

/**
 * 任务记录与大型 diff 产物的原子持久化存储。
 * - 任务元数据保存于 `<storageDir>/tasks.json`
 * - 大型 diff 单独保存于 `<storageDir>/diffs/<taskId>.diff`，避免膨胀主状态文件
 */
export class TaskStore {
	private readonly tasksFilePath: string;
	private readonly diffsDirPath: string;
	private writeChain: Promise<void> = Promise.resolve();

	public constructor(private readonly storageDir: string) {
		this.tasksFilePath = path.join(storageDir, 'tasks.json');
		this.diffsDirPath = path.join(storageDir, 'diffs');
	}

	public async loadAll(): Promise<TaskRecord[]> {
		try {
			const raw = await fs.readFile(this.tasksFilePath, 'utf8');
			const parsed = JSON.parse(raw) as Partial<PersistedTaskState>;
			if (!Array.isArray(parsed.tasks)) {
				return [];
			}
			return parsed.tasks;
		} catch {
			return [];
		}
	}

	public async saveAll(tasks: TaskRecord[]): Promise<void> {
		const payload: PersistedTaskState = {
			version: 1,
			updatedAt: Date.now(),
			tasks,
		};
		const serialized = JSON.stringify(payload, null, 2);
		this.writeChain = this.writeChain
			.catch(() => undefined)
			.then(async () => {
				await fs.mkdir(this.storageDir, { recursive: true });
				const tempPath = `${this.tasksFilePath}.${process.pid}.${Date.now()}.tmp`;
				await fs.writeFile(tempPath, serialized, 'utf8');
				await fs.rename(tempPath, this.tasksFilePath);
			});
		return this.writeChain;
	}

	public async saveDiff(taskId: string, diffText: string): Promise<string> {
		await fs.mkdir(this.diffsDirPath, { recursive: true });
		const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
		const diffPath = path.join(this.diffsDirPath, `${safeId}.diff`);
		const tempPath = `${diffPath}.${process.pid}.${Date.now()}.tmp`;
		await fs.writeFile(tempPath, diffText, 'utf8');
		await fs.rename(tempPath, diffPath);
		return diffPath;
	}

	public async readDiff(taskId: string): Promise<string> {
		const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
		const diffPath = path.join(this.diffsDirPath, `${safeId}.diff`);
		try {
			return await fs.readFile(diffPath, 'utf8');
		} catch {
			return '';
		}
	}
}
