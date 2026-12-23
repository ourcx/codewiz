import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import {
	isReadOnlyTask,
	type TaskExecutor,
	type TaskExecutorCallbacks,
	type TaskRecord,
} from '../tasks/types.js';

import { loadNativeModels, nativeAgentBinary, nativeModelError } from './codex/models.js';

const execFileAsync = promisify(execFile);

export class TraexTaskExecutor implements TaskExecutor {
	public readonly id = 'traex' as const;
	private readonly active = new Map<
		string,
		{ child: ChildProcessWithoutNullStreams; cancelled: boolean }
	>();

	public constructor(private readonly binary = nativeAgentBinary('traex')) {}

	public async checkAvailability() {
		try {
			const { stdout } = await execFileAsync(this.binary, ['--version'], { timeout: 5_000 });
			return { available: true, version: stdout.trim() };
		} catch {
			return { available: false, reason: '未找到可用的 traex，请检查安装或 CODEWIZ_TRAEX_PATH。' };
		}
	}

	public async startTask(task: TaskRecord, prompt: string, callbacks: TaskExecutorCallbacks) {
		const cwd = task.executionWorkspaceRoot ?? task.workspaceRoot;
		let model = task.model;
		if (!model) {
			const models = await loadNativeModels('traex', cwd);
			model = (models.find((option) => option.isDefault) ?? models[0])?.value;
		}
		const directory = await mkdtemp(join(tmpdir(), 'codewiz-traex-'));
		const resultPath = join(directory, 'result.md');
		const env = { ...process.env };
		delete env.CODEWIZ_TASK_TOKEN;
		const child = spawn(
			this.binary,
			[
				'-a',
				'never',
				'exec',
				'--sandbox',
				isReadOnlyTask(task)
					? 'read-only'
					: task.permissionMode && task.permissionMode !== 'full-access'
						? 'workspace-write'
						: 'danger-full-access',
				...(model ? ['--model', model] : []),
				'--skip-git-repo-check',
				'--color',
				'never',
				'--json',
				'-C',
				cwd,
				'-o',
				resultPath,
				'-',
			],
			{ cwd, env, detached: process.platform !== 'win32' },
		);
		const state = { child, cancelled: false };
		this.active.set(task.taskId, state);
		let stderr = '';
		let startupError: string | undefined;
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			this.stop(child);
		}, 600_000);
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk: string) => {
			stderr = (stderr + chunk).slice(-2_000);
		});
		child.on('error', (error) => {
			startupError = error.message;
		});
		child.stdin.on('error', () => undefined);
		createInterface({ input: child.stdout }).on('line', (line: string) => {
			try {
				const event = JSON.parse(line) as {
					type?: string;
					thread_id?: string;
					item?: {
						type?: string;
						id?: string;
						command?: string;
						exit_code?: number;
						aggregated_output?: string;
						changes?: Array<{ path: string }>;
					};
				};
				if (event.type === 'thread.started' && event.thread_id) {
					callbacks.onNativeIds?.({ threadId: event.thread_id });
				}
				const item = event.item;
				if (event.type === 'item.completed' && item?.type === 'file_change') {
					callbacks.onFileTouched?.(item.changes?.map(({ path }) => path) ?? []);
				}
				if (item?.type === 'command_execution' && item.id && item.command) {
					const command = { id: item.id, command: item.command, cwd };
					if (event.type === 'item.started') {
						callbacks.onCommandStarted?.(command);
					} else if (event.type === 'item.completed') {
						callbacks.onCommandCompleted?.({
							...command,
							exitCode: item.exit_code ?? null,
							status: item.exit_code === 0 ? 'passed' : 'failed',
							output: item.aggregated_output ?? '',
						});
					}
				}
			} catch {
				// 忽略 CLI 的普通日志行，退出状态和结果文件由 close 统一确认。
			}
		});
		child.once('close', (code) => {
			clearTimeout(timer);
			this.active.delete(task.taskId);
			void readFile(resultPath, 'utf8')
				.catch(() => '')
				.then((finalText) => {
					const completed = code === 0 && Boolean(finalText.trim()) && !timedOut;
					callbacks.onTurnCompleted?.({
						status: state.cancelled ? 'cancelled' : completed ? 'completed' : 'failed',
						finalText,
						error:
							state.cancelled || completed
								? undefined
								: (startupError ??
									(timedOut
										? 'TraeX 执行超时。'
										: stderr
											? nativeModelError(stderr)
											: `TraeX 退出码 ${code}，未确认结果。`)),
					});
				})
				.finally(() => rm(directory, { recursive: true, force: true }).catch(() => undefined));
		});
		child.stdin.end(prompt);
		return {};
	}

	public async steerTask() {
		return {
			deliveryStatus: 'rejected' as const,
			reason: 'TraeX 非交互任务当前不接受实时追加指令。',
		};
	}

	public async cancelTask(task: TaskRecord) {
		const state = this.active.get(task.taskId);
		if (!state) {
			throw new Error('找不到活跃 TraeX 任务。');
		}
		state.cancelled = true;
		this.stop(state.child);
	}

	public async respondApproval() {
		throw new Error('TraeX 任务不接受交互式审批。');
	}

	public dispose() {
		for (const { child } of this.active.values()) {
			this.stop(child);
		}
	}

	private stop(child: ChildProcessWithoutNullStreams) {
		if (process.platform === 'win32' || !child.pid) {
			child.kill();
			return;
		}
		try {
			process.kill(-child.pid, 'SIGTERM');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
				throw error;
			}
		}
	}
}
