import { isExecutionPermissionMode } from '../../shared/execution-permissions.js';
import { isTaskBackend } from '../../shared/agent-routing.js';
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { StartBatchTaskSpec, StartTaskInput, TaskManager } from './manager.js';
import { toContextRefs, toStringArray } from './tools.js';

const MAX_REQUEST_BYTES = 128 * 1024;

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
	const buffers: Buffer[] = [];
	let bytes = 0;
	for await (const chunk of request) {
		bytes += chunk.length;
		if (bytes > MAX_REQUEST_BYTES) {
			throw new Error('任务请求过大。');
		}
		buffers.push(chunk);
	}
	const body: unknown = JSON.parse(Buffer.concat(buffers).toString('utf8') || '{}');
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		throw new Error('任务请求必须是 JSON 对象。');
	}
	return body as Record<string, unknown>;
}

function stringField(body: Record<string, unknown>, key: string): string {
	const value = body[key];
	if (typeof value !== 'string' || !value.trim()) {
		throw new Error(`缺少任务字段 ${key}。`);
	}
	return value.trim();
}

export function createTaskServer(manager: TaskManager, workspaceRoot: string, token: string) {
	if (token.length < 32) {
		throw new Error('CODEWIZ_TASK_TOKEN 至少需要 32 个字符。');
	}
	const expectedAuth = Buffer.from(`Bearer ${token}`);
	return createServer(async (request, response) => {
		const send = (status: number, value: unknown) => {
			response.writeHead(status, {
				'content-type': 'application/json',
				'cache-control': 'no-store',
			});
			response.end(JSON.stringify(value));
		};
		const suppliedAuth = Buffer.from(request.headers.authorization ?? '');
		if (
			suppliedAuth.length !== expectedAuth.length ||
			!timingSafeEqual(suppliedAuth, expectedAuth)
		) {
			send(401, { error: '任务服务认证失败。' });
			return;
		}

		try {
			const url = new URL(request.url ?? '/', 'http://localhost');
			await manager.init();
			if (request.method === 'GET' && url.pathname === '/v1/tasks') {
				send(200, { workspaceRoot, tasks: manager.listTasks() });
				return;
			}
			if (request.method === 'POST' && url.pathname === '/v1/tasks') {
				const body = await readBody(request);
				const brief = body.brief as Record<string, unknown> | undefined;
				if (!brief || typeof brief !== 'object') {
					throw new Error('缺少派工单 brief。');
				}
				if (body.backend !== undefined && !isTaskBackend(body.backend)) {
					throw new Error('未知任务执行端。');
				}
				const input: StartTaskInput = {
					permissionMode: isExecutionPermissionMode(body.permissionMode)
						? body.permissionMode
						: undefined,
					model: typeof body.model === 'string' ? body.model : undefined,
					backend: isTaskBackend(body.backend) ? body.backend : undefined,
					workspaceRoot,
					dispatchKey: stringField(body, 'dispatchKey'),
					conversationId: stringField(body, 'conversationId'),
					originMessageId: stringField(body, 'originMessageId'),
					readonly: body.readonly === true ? true : undefined,
					isolateWorktree: body.isolateWorktree === true ? true : undefined,
					batchId: typeof body.batchId === 'string' ? body.batchId : undefined,
					dependsOn: Array.isArray(body.dependsOn) ? toStringArray(body.dependsOn) : undefined,
					autoReview: body.autoReview === true ? true : undefined,
					autoReviewBackend: isTaskBackend(body.autoReviewBackend)
						? body.autoReviewBackend
						: undefined,
					continueFromTaskId:
						typeof body.continueFromTaskId === 'string' ? body.continueFromTaskId : undefined,
					brief: {
						goal: stringField(brief, 'goal'),
						constraints: toStringArray(brief.constraints),
						acceptance: toStringArray(brief.acceptance),
						scope: toStringArray(brief.scope),
						contextRefs: toContextRefs(brief.contextRefs),
					},
				};
				send(202, await manager.startTask(input));
				return;
			}
			if (request.method === 'POST' && url.pathname === '/v1/batches') {
				const body = await readBody(request);
				const rawTasks = Array.isArray(body.tasks) ? body.tasks : [];
				const tasks: StartBatchTaskSpec[] = rawTasks.map((entry, idx) => {
					const item = entry as Record<string, unknown>;
					const itemBrief = (item.brief as Record<string, unknown> | undefined) ?? item;
					return {
						key: typeof item.key === 'string' && item.key.trim() ? item.key.trim() : `t${idx + 1}`,
						backend: isTaskBackend(item.backend) ? item.backend : undefined,
						model: typeof item.model === 'string' ? item.model : undefined,
						permissionMode: isExecutionPermissionMode(item.permissionMode)
							? item.permissionMode
							: undefined,
						readonly: item.readonly === true ? true : undefined,
						isolateWorktree:
							typeof item.isolateWorktree === 'boolean' ? item.isolateWorktree : undefined,
						dependsOnKeys: Array.isArray(item.dependsOnKeys)
							? toStringArray(item.dependsOnKeys)
							: undefined,
						autoReview: item.autoReview === true ? true : undefined,
						autoReviewBackend: isTaskBackend(item.autoReviewBackend)
							? item.autoReviewBackend
							: undefined,
						brief: {
							goal: stringField(itemBrief, 'goal'),
							constraints: toStringArray(itemBrief.constraints),
							acceptance: toStringArray(itemBrief.acceptance),
							scope: toStringArray(itemBrief.scope),
							contextRefs: toContextRefs(itemBrief.contextRefs),
						},
					};
				});
				send(
					202,
					await manager.startBatch({
						workspaceRoot,
						conversationId: stringField(body, 'conversationId'),
						originMessageId: stringField(body, 'originMessageId'),
						batchKey: stringField(body, 'batchKey'),
						isolateParallelWrites:
							typeof body.isolateParallelWrites === 'boolean'
								? body.isolateParallelWrites
								: undefined,
						tasks,
					}),
				);
				return;
			}
			const batchMatch = /^\/v1\/batches\/(batch_[a-f0-9]+)$/.exec(url.pathname);
			if (request.method === 'GET' && batchMatch?.[1]) {
				send(200, manager.getBatchSummary(batchMatch[1]));
				return;
			}
			const match = /^\/v1\/tasks\/(task_[a-f0-9]+)(?:\/([a-z]+))?$/.exec(url.pathname);
			const taskId = match?.[1];
			if (!taskId || !manager.getTask(taskId)) {
				send(404, { error: '找不到任务。' });
				return;
			}
			const action = match?.[2];
			if (request.method === 'GET') {
				switch (action) {
					case undefined:
						send(200, manager.getTask(taskId));
						return;
					case 'diff':
						send(
							200,
							await manager.readTaskDiff(
								taskId,
								url.searchParams.get('file') ?? undefined,
								Number(url.searchParams.get('offset')) || 0,
								Number(url.searchParams.get('limit')) || 12_000,
							),
						);
						return;
					case 'verification':
						send(200, manager.readVerification(taskId, url.searchParams.get('id') ?? undefined));
						return;
				}
			}
			if (request.method === 'POST') {
				switch (action) {
					case 'review': {
						const { backend } = await readBody(request);
						send(
							202,
							await manager.startReview(taskId, isTaskBackend(backend) ? backend : undefined),
						);
						return;
					}
					case 'merge':
						send(200, await manager.mergeWorktree(taskId));
						return;
					case 'discard':
						await manager.discardWorktree(taskId);
						send(200, manager.getTask(taskId));
						return;
					case 'cancel':
						await manager.cancelTask(taskId);
						send(200, manager.getTask(taskId));
						return;
					case 'reconcile':
						send(200, await manager.reconcileTask(taskId));
						return;
					case 'instruction': {
						const body = await readBody(request);
						send(
							200,
							await manager.appendInstruction(
								taskId,
								stringField(body, 'text'),
								typeof body.originMessageId === 'string' ? body.originMessageId : undefined,
							),
						);
						return;
					}
					case 'approval': {
						const body = await readBody(request);
						if (typeof body.approved !== 'boolean') {
							throw new Error('审批决定必须是布尔值。');
						}
						await manager.respondApproval(taskId, stringField(body, 'approvalId'), body.approved);
						send(200, manager.getTask(taskId));
						return;
					}
				}
			}
			send(404, { error: '找不到任务操作。' });
		} catch (error) {
			send(400, { error: error instanceof Error ? error.message : String(error) });
		}
	});
}
