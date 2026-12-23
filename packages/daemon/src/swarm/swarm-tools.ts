import * as crypto from 'node:crypto';
import type {
	ContextHubPatch,
	SwarmAddRequest,
	SwarmBackend,
	ToolApprovalPolicy,
	ToolCategory,
	ToolSideEffect,
} from '@codewiz/shared';
import type { UnifiedContextHub } from '../context/hub.js';
import type { RuntimeRegistry } from '../runtime/worker-runtime.js';
import type { SwarmEngine } from './engine.js';

export interface DaemonAgentTool<TArgs = Record<string, unknown>, TResult = unknown> {
	type: 'function';
	name: string;
	description: string;
	category: ToolCategory;
	sideEffect: ToolSideEffect;
	approval: ToolApprovalPolicy;
	inputSchema: Record<string, unknown>;
	handler: (args: TArgs, ctx?: { caller?: string; cwd?: string }) => Promise<TResult>;
}

export interface SwarmToolsDeps {
	swarm: SwarmEngine;
	contextHub: UnifiedContextHub;
	runtimes: RuntimeRegistry;
}

function makeDelegateBackendTool(
	backend: SwarmBackend,
	description: string,
	deps: SwarmToolsDeps,
): DaemonAgentTool<Record<string, unknown>> {
	return {
		type: 'function',
		name: `call_${backend}`,
		description,
		category: 'swarm',
		sideEffect: 'write',
		approval: 'never',
		inputSchema: {
			type: 'object',
			properties: {
				prompt: { type: 'string', description: '发送给目标后端的完整任务指令。' },
				cwd: { type: 'string', description: '可选工作目录，默认当前工作区根目录。' },
				model: { type: 'string', description: '可选模型名。' },
				readonly: { type: 'boolean', description: '是否以只读模式执行（默认 false）。' },
				sessionId: { type: 'string', description: '可选复用的会话 ID。' },
			},
			required: ['prompt'],
		},
		handler: async (args, ctx) => {
			const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
			if (!prompt) {
				return { ok: false, error: 'prompt 不能为空。' };
			}
			const startedAt = Date.now();
			const cwd =
				(typeof args.cwd === 'string' && args.cwd.trim()) ||
				ctx?.cwd ||
				deps.contextHub.getState().workspaceRoot;
			const sessionId =
				(typeof args.sessionId === 'string' && args.sessionId.trim()) ||
				`tool_${backend}_${crypto.randomUUID().slice(0, 8)}`;
			const runtime = deps.runtimes.require(backend);
			const contextPrefix = deps.contextHub.projectForBackend(backend, 0);
			const handle = await runtime.startSession({
				sessionId,
				cwd,
				model: typeof args.model === 'string' ? args.model : undefined,
				readonly: args.readonly === true,
				systemPromptAppend: contextPrefix || undefined,
			});
			try {
				const result = await runtime.sendPrompt(handle.sessionId, prompt);
				return {
					ok: result.status === 'completed',
					backend,
					sessionId: handle.sessionId,
					sessionRef: result.sessionRef ?? handle.sessionRef,
					status: result.status,
					text: result.text,
					error: result.error,
					durationMs: Date.now() - startedAt,
				};
			} finally {
				if (typeof args.sessionId !== 'string') {
					await runtime.disposeSession(handle.sessionId).catch(() => undefined);
				}
			}
		},
	};
}

export function makeSwarmTools(deps: SwarmToolsDeps): DaemonAgentTool[] {
	return [
		{
			type: 'function',
			name: 'swarm_status',
			description: '查询当前蜂巢会话、频道和全部成员（Roster）状态。',
			category: 'swarm',
			sideEffect: 'read',
			approval: 'never',
			inputSchema: { type: 'object', properties: {} },
			handler: async () => deps.swarm.getStatus(),
		},
		{
			type: 'function',
			name: 'swarm_add',
			description:
				'向蜂巢添加一个或多个 Worker/Verifier 成员并发布公开任务 Brief（支持 share/branch worktree 隔离、热上下文 fork 与 n/tasks 分片）。',
			category: 'swarm',
			sideEffect: 'write',
			approval: 'never',
			inputSchema: {
				type: 'object',
				properties: {
					name: { type: 'string' },
					role: { type: 'string', enum: ['worker', 'verifier', 'monitor'] },
					backend: { type: 'string', enum: ['pi', 'codex', 'gemini', 'traex'] },
					model: { type: 'string' },
					brief: { type: 'string' },
					channelId: { type: 'string' },
					workspaceMode: { type: 'string', enum: ['inherit', 'share', 'branch'] },
					forkFrom: { type: 'string' },
					n: { type: 'number' },
					tasks: { type: 'array', items: { type: 'string' } },
				},
				required: ['name', 'brief'],
			},
			handler: async (args, ctx) =>
				deps.swarm.addMember(args as unknown as SwarmAddRequest, ctx?.caller ?? 'coordinator'),
		},
		{
			type: 'function',
			name: 'swarm_kill',
			description:
				'永久终止蜂巢成员并清理其隔离工作树（默认拦截未合并 worktree，传 force=true 可强清）。',
			category: 'swarm',
			sideEffect: 'destructive',
			approval: 'never',
			inputSchema: {
				type: 'object',
				properties: {
					name: { type: 'string' },
					force: { type: 'boolean' },
				},
				required: ['name'],
			},
			handler: async (args) =>
				deps.swarm.killMember({
					name: String(args.name ?? ''),
					force: args.force === true,
				}),
		},
		{
			type: 'function',
			name: 'swarm_model',
			description: '切换指定成员、分片组或全体成员的后端/模型，保留会话连续性。',
			category: 'swarm',
			sideEffect: 'none',
			approval: 'never',
			inputSchema: {
				type: 'object',
				properties: {
					name: { type: 'string' },
					backend: { type: 'string', enum: ['pi', 'codex', 'gemini', 'traex'] },
					model: { type: 'string' },
					reason: { type: 'string' },
				},
			},
			handler: async (args) =>
				deps.swarm.switchModel({
					name: typeof args.name === 'string' ? args.name : undefined,
					backend: args.backend as SwarmBackend | undefined,
					model: typeof args.model === 'string' ? args.model : undefined,
					reason: typeof args.reason === 'string' ? args.reason : undefined,
				}),
		},
		{
			type: 'function',
			name: 'board_post',
			description: '向蜂巢看板（或指定频道）发布消息，@mention 将按门铃机制自动唤醒目标成员。',
			category: 'swarm',
			sideEffect: 'none',
			approval: 'never',
			inputSchema: {
				type: 'object',
				properties: {
					text: { type: 'string' },
					channelId: { type: 'string' },
					kind: {
						type: 'string',
						enum: ['brief', 'post', 'done', 'question', 'blocker', 'system'],
					},
				},
				required: ['text'],
			},
			handler: async (args, ctx) =>
				deps.swarm.postMessage({
					author: ctx?.caller ?? 'coordinator',
					text: String(args.text ?? ''),
					channelId: typeof args.channelId === 'string' ? args.channelId : undefined,
					kind: args.kind as 'post' | undefined,
				}),
		},
		{
			type: 'function',
			name: 'board_read',
			description: '按游标 since、精确序号 seqs 或频道读取蜂巢看板消息。',
			category: 'swarm',
			sideEffect: 'read',
			approval: 'never',
			inputSchema: {
				type: 'object',
				properties: {
					channelId: { type: 'string' },
					since: { type: 'number' },
					seqs: { type: 'array', items: { type: 'number' } },
					limit: { type: 'number' },
				},
			},
			handler: async (args) =>
				deps.swarm.readBoard({
					channelId: typeof args.channelId === 'string' ? args.channelId : undefined,
					since: typeof args.since === 'number' ? args.since : undefined,
					seqs: Array.isArray(args.seqs) ? (args.seqs as number[]) : undefined,
					limit: typeof args.limit === 'number' ? args.limit : undefined,
				}),
		},
		{
			type: 'function',
			name: 'board_wait',
			description: '将当前成员置为 waiting 零成本休眠，直至看板出现匹配 @mention 的新消息。',
			category: 'swarm',
			sideEffect: 'none',
			approval: 'never',
			inputSchema: {
				type: 'object',
				properties: {
					since: { type: 'number' },
					mentionsOnly: { type: 'boolean' },
				},
				required: ['since'],
			},
			handler: async (args, ctx) =>
				deps.swarm.waitBoard({
					memberName: ctx?.caller ?? 'coordinator',
					since: Number(args.since ?? 0),
					mentionsOnly: typeof args.mentionsOnly === 'boolean' ? args.mentionsOnly : true,
				}),
		},
		{
			type: 'function',
			name: 'context_hub_read',
			description:
				'读取统一上下文中心（全局规则、钉选文件/选区、蜂巢共享记忆与工作区环境），或按 blobId 读取大内容。',
			category: 'swarm',
			sideEffect: 'read',
			approval: 'never',
			inputSchema: {
				type: 'object',
				properties: {
					blobId: { type: 'string', description: '可选，读取指定 SHA-256 blob 原文。' },
				},
			},
			handler: async (args) => {
				if (typeof args.blobId === 'string' && args.blobId.trim()) {
					const buf = await deps.contextHub.readBlob(args.blobId.trim());
					return buf
						? { blobId: args.blobId.trim(), text: buf.toString('utf8') }
						: { error: `找不到 blob：${args.blobId}` };
				}
				return deps.contextHub.getState();
			},
		},
		{
			type: 'function',
			name: 'context_hub_update',
			description:
				'更新统一上下文中心（增删全局规则、钉选上下文条目、蜂巢共享记忆或运行时默认配置）。',
			category: 'swarm',
			sideEffect: 'write',
			approval: 'never',
			inputSchema: {
				type: 'object',
				properties: {
					expectedVersion: { type: 'number' },
					upsertRules: { type: 'array', items: { type: 'object' } },
					removeRuleIds: { type: 'array', items: { type: 'string' } },
					upsertItems: { type: 'array', items: { type: 'object' } },
					removeItemIds: { type: 'array', items: { type: 'string' } },
					upsertMemory: { type: 'array', items: { type: 'object' } },
					removeMemoryKeys: { type: 'array', items: { type: 'string' } },
				},
			},
			handler: async (args) => deps.contextHub.patch(args as unknown as ContextHubPatch),
		},
		makeDelegateBackendTool(
			'codex',
			'直接委托 Codex 专职后端执行编码、重构或深度排查任务（默认无沙箱）。',
			deps,
		),
		makeDelegateBackendTool(
			'gemini',
			'直接委托 Gemini 专职后端执行长上下文分析、方案评估或推理任务。',
			deps,
		),
		makeDelegateBackendTool(
			'traex',
			'直接委托 TraeX 专职后端执行代码实现或异构交叉验收任务（默认无沙箱）。',
			deps,
		),
		makeDelegateBackendTool('pi', '直接委托 Pi 统一运行时执行通用编码、工具链或工作流任务。', deps),
	];
}
