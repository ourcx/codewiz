import type { ExecutionPermissionMode } from '../../../shared/execution-permissions.js';
import { defineAgentTool } from '../../tool.js';
import {
	nativeApprovalResponse,
	nativeThreadPermissions,
	readNativeApproval,
} from './permissions.js';
import type { RunAgentOptions, RunAgentResult } from '../../loop.js';
import type { ToolRegistry } from '../../registry.js';
import { chooseNativeModel, nativeAgentBinary, nativeModelError } from './models.js';
import { CodexAppServerClient } from './client.js';
import { asRecord, asString, buildUserTextInput, extractThreadIdFromParams } from './protocol.js';

export async function runCodexConversation(
	registry: ToolRegistry,
	options: RunAgentOptions,
	cwd: string,
	backend: 'codex' | 'traex' = 'codex',
	permissionMode: ExecutionPermissionMode | 'read-only' = 'full-access',
): Promise<RunAgentResult> {
	const permissions = nativeThreadPermissions(
		permissionMode === 'auto-review' && backend === 'traex' ? 'ask' : permissionMode,
	);
	const approvalTool = defineAgentTool({
		name: `${backend} 权限审批`,
		category: 'builtin',
		sideEffect: 'write',
		inputSchema: { type: 'object' },
		handler: async () => undefined,
	});
	const leadDispatch =
		Array.isArray(options.metadata?.leadExecutors) && options.metadata.leadExecutors.length > 0;
	const tools = registry
		.all()
		.filter(
			(tool) =>
				tool.category === 'task' &&
				((tool.approval === 'never' &&
					(tool.sideEffect === 'read' || tool.sideEffect === 'none')) ||
					(leadDispatch && tool.name === 'start_agent_task')),
		);
	const signal = options.signal ?? new AbortController().signal;
	const messages = [...options.messages];
	let threadId: string | undefined;
	let finalText = '';
	let streamed = false;
	let resolveTurn!: () => void;
	let rejectTurn!: (error: unknown) => void;
	const turnCompleted = new Promise<void>((resolve, reject) => {
		resolveTurn = resolve;
		rejectTurn = reject;
	});
	void turnCompleted.catch(() => undefined);
	const client = new CodexAppServerClient({
		codexBinary: nativeAgentBinary(backend),
		cwd,
		onClose: (reason) => rejectTurn(new Error(reason)),
		onNotification: (notification) => {
			if (!threadId || extractThreadIdFromParams(notification.params) !== threadId) {
				return;
			}
			const params = asRecord(notification.params);
			if (notification.method === 'item/agentMessage/delta') {
				const text = asString(params?.delta);
				if (text) {
					streamed = true;
					options.onTextDelta?.(text);
				}
			}
			if (notification.method === 'item/completed') {
				const item = asRecord(params?.item);
				if (item?.type === 'agentMessage') {
					finalText = asString(item.text) ?? finalText;
				}
			}
			if (notification.method === 'turn/completed') {
				const turn = asRecord(params?.turn);
				if (turn?.status === 'completed') {
					resolveTurn();
				} else {
					rejectTurn(
						new Error(
							asString(asRecord(turn?.error)?.message) ?? 'Codex 对话结束，未收到成功状态。',
						),
					);
				}
			}
		},
		onServerRequest: (request) => {
			const params = asRecord(request.params);
			const approval = readNativeApproval(request.method, params);
			if (approval && threadId && params?.threadId === threadId) {
				const permissionGrant = 'permissions' in approval ? approval.permissions : undefined;
				const id = `${threadId}:approval:${request.id}`;
				if (permissions.approvalPolicy === 'never' || signal.aborted || !options.onToolStart) {
					client.respond(request.id, nativeApprovalResponse(false, permissionGrant));
					return;
				}
				void Promise.resolve(options.onToolStart(approvalTool, { ...approval }, id))
					.catch(() => false)
					.then((allowed) => {
						if (!client.isConnected()) return;
						const approved = allowed && !signal.aborted;
						client.respond(request.id, nativeApprovalResponse(approved, permissionGrant));
						if (approved)
							options.onToolResult?.(approvalTool, { message: '已批准本次权限请求。' }, id);
					});
				return;
			}
			const tool = tools.find((item) => item.name === params?.tool);
			if (
				request.method !== 'item/tool/call' ||
				!threadId ||
				params?.threadId !== threadId ||
				!tool
			) {
				client.respondError(request.id, -32601, '当前 Codex 对话未开放此工具。');
				return;
			}
			const args = asRecord(params.arguments) ?? {};
			const id = asString(params.callId) ?? String(request.id);
			const requiresApproval = tool.name === 'start_agent_task';
			options.onToolCall?.(tool, args, id, requiresApproval);
			void Promise.resolve()
				.then(async () => {
					signal.throwIfAborted();
					if (requiresApproval && !(await options.onToolStart?.(tool, args, id))) {
						return { error: 'user_denied' };
					}
					signal.throwIfAborted();
					return tool.handler(args, {
						signal,
						workspace: options.workspace,
						metadata: options.metadata,
					});
				})
				.catch((error: unknown) => ({
					error: error instanceof Error ? error.message : String(error),
				}))
				.then((result) => {
					const text = (JSON.stringify(result) ?? '').slice(0, 20_000);
					if (asRecord(result)?.error !== 'user_denied') options.onToolResult?.(tool, result, id);
					if (client.isConnected()) {
						client.respond(request.id, {
							success: !asRecord(result)?.error,
							contentItems: [{ type: 'inputText', text }],
						});
					}
				})
				.catch((error: unknown) => rejectTurn(error));
		},
	});
	const abort = () => {
		rejectTurn(new Error('已停止 Codex 回复。'));
		client.dispose();
	};
	const timer = setTimeout(() => {
		rejectTurn(new Error('Codex 对话超时。'));
		client.dispose();
	}, 300_000);
	signal.addEventListener('abort', abort, { once: true });
	try {
		signal.throwIfAborted();
		await client.connect();
		const model = await chooseNativeModel(client, options.model);
		const response = asRecord(
			await client.request('thread/start', {
				model,
				cwd,
				...permissions,
				ephemeral: true,
				developerInstructions: messages
					.filter((item) => item.role === 'system')
					.map((item) => item.content)
					.join('\n'),
				dynamicTools: tools.map((item) => ({
					type: 'function',
					name: item.name,
					description: item.description ?? '',
					inputSchema: item.inputSchema,
				})),
			}),
		);
		threadId = asString(asRecord(response?.thread)?.id);
		if (!threadId) {
			throw new Error('Codex App Server 未返回会话 ID。');
		}
		const transcript = messages
			.filter((item) => item.role !== 'system')
			.map((item) => {
				const content =
					typeof item.content === 'string' ? item.content : JSON.stringify(item.content);
				return `[${item.role}] ${item.role === 'tool' ? content.slice(0, 3_000) : content}`;
			})
			.join('\n\n');
		await client.request('turn/start', { threadId, input: buildUserTextInput(transcript) });
		await turnCompleted;
		if (finalText && !streamed) {
			options.onTextDelta?.(finalText);
		}
		messages.push({ role: 'assistant', content: finalText });
		return { messages, steps: 1, lastAssistantText: finalText };
	} catch (error) {
		throw new Error(nativeModelError(error));
	} finally {
		clearTimeout(timer);
		signal.removeEventListener('abort', abort);
		client.dispose();
	}
}
