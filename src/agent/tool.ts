import type { JSONSchema, LLMTool } from '../chat/basics/tool.js';
import type { WorkspaceFileSandbox } from './sandbox/workspaceFiles.js';

// 统一的工具分类，主要给上层做筛选、审批和后续埋点用。
/**
 * 工具分类
 * @description 工具分类，主要给上层做筛选、审批和后续埋点用。
 */
export type AgentToolCategory =
	'builtin' | 'skill' | 'rag' | 'terminal' | 'mcp' | 'sub_agent' | 'task';
/**
 * 工具副作用
 * @description 工具副作用，主要给上层做筛选、审批和后续埋点用。
 */
export type AgentToolSideEffect = 'none' | 'read' | 'write' | 'destructive';
/**
 * 工具审批
 * @description 工具审批，主要给上层做筛选、审批和后续埋点用。
 */
export type AgentToolApproval = 'never' | 'once' | 'always';

// ToolCtx 是 agent runtime 注入给 handler 的执行上下文。
// 原理：
// handler 不应该直接依赖 UI 或全局单例，而是通过 ctx 拿到：
// - signal：用于响应取消
// - stream：用于把工具执行中的增量输出抛回上层
// - userId / metadata：用于审计、鉴权或透传上下文
export interface ToolCtx {
	signal: AbortSignal;
	// 普通读写工具必须通过该 broker 访问工作区，禁止在 handler 内直接调用 node:fs。
	workspace?: WorkspaceFileSandbox;
	stream?: (chunk: string) => void;
	model?: string;
	userId?: string;
	metadata?: Record<string, unknown>;
}

// AgentTool 是内部完整形态：
// - 对 LLM 暴露的是 name / description / inputSchema
// - 对 agent runtime 暴露的是 handler / approval / sideEffect 这些执行元数据
export interface AgentTool<
	A extends Record<string, unknown> = Record<string, unknown>,
	R = unknown,
> extends LLMTool {
	category: AgentToolCategory;
	sideEffect: AgentToolSideEffect;
	approval?: AgentToolApproval;
	streaming?: boolean;
	handler: (args: A, ctx: ToolCtx) => Promise<R> | AsyncIterable<R>;
}

// Registry/loop 需要能存放“任意参数形态”的工具。
// 这里用 any 是有意的：工具的具体参数类型只在 defineAgentTool 的 handler 内部校验，
// 一旦放进 registry，agent loop 只能拿到 LLM 生成的未知 JSON 参数。
export type AnyAgentTool = AgentTool<any, unknown>;

// defineAgentTool 的作用是把工具定义收口成统一形态，
// 避免每个 provider 自己手写 { type: 'function', ... } 这类样板。
export function defineAgentTool<
	A extends Record<string, unknown> = Record<string, unknown>,
	R = unknown,
>(tool: {
	name: string;
	description?: string;
	strict?: boolean;
	inputSchema: JSONSchema;
	category: AgentToolCategory;
	sideEffect: AgentToolSideEffect;
	approval?: AgentToolApproval;
	streaming?: boolean;
	handler: (args: A, ctx: ToolCtx) => Promise<R> | AsyncIterable<R>;
}): AgentTool<A, R> {
	return {
		type: 'function',
		...tool,
	};
}

// 发给 LLM 时要剥离内部执行信息，避免把 handler / approval 一起暴露出去。
export function toLlmTool(tool: AnyAgentTool): LLMTool {
	return {
		type: 'function',
		name: tool.name,
		description: tool.description,
		strict: tool.strict,
		inputSchema: tool.inputSchema,
	};
}
