import type { LLMClient } from '../chat/client/LLMClient.js';
import type { LLMMessage, LLMToolCall } from '../chat/basics/message.js';
import type { LLMToolChoice } from '../chat/basics/tool.js';

import type { AnyAgentTool, ToolCtx } from './tool.js';
import type { ToolRegistry } from './registry.js';
import type { LLMUsage } from '../chat/index.js';

// runAgent 的入参是“单次 agent 会话”的配置。
// 注意这里接收的是已经构造好的 messages，而不是 userInput，
// 这样 extension 可以继续复用自己已有的上下文拼接逻辑。
export interface RunAgentOptions {
	model: string;
	messages: LLMMessage[];
	maxSteps?: number;
	temperature?: number;
	topP?: number;
	maxTokens?: number;
	returnOnStepLimit?: boolean;
	toolChoice?: LLMToolChoice;
	signal?: AbortSignal;
	metadata?: Record<string, unknown>;
	userId?: string;
	toolTimeoutMs?: number;
	maxToolResultChars?: number;
	onTextDelta?: (delta: string) => void;
	onAssistantMessage?: (message: LLMMessage) => void;
	onToolStart?: (
		tool: AnyAgentTool,
		args: Record<string, unknown>,
		toolCallId: string,
	) => Promise<boolean> | boolean;
	onToolCall?: (
		tool: AnyAgentTool,
		args: Record<string, unknown>,
		toolCallId: string,
		requiresApproval: boolean,
	) => void;
	onToolChunk?: (tool: AnyAgentTool, chunk: string, toolCallId: string) => void;
	onToolResult?: (tool: AnyAgentTool, result: unknown, toolCallId: string) => void;
	onUsage?: (usage: LLMUsage, step: number) => void;
}

// 返回最终消息列表，方便后续如果要做会话持久化或调试回放，可以直接拿到完整轨迹。
export interface RunAgentResult {
	messages: LLMMessage[];
	steps: number;
	lastAssistantText: string;
	stoppedByStepLimit?: boolean;
	stoppedByTokenLimit?: boolean;
}

// runAgent 是 src/chat 之上的一层循环：
// 1. 先把本轮 tools 交给 LLM
// 2. 收集 assistant 文本和 tool call
// 3. 执行 tool handler
// 4. 把 tool 结果回填成 role:'tool' 消息，再进入下一轮
export async function runAgent(
	client: LLMClient,
	registry: ToolRegistry,
	options: RunAgentOptions,
): Promise<RunAgentResult> {
	const messages = [...options.messages];
	const maxSteps = options.maxSteps ?? 8;
	const approvedOnce = new Set<string>();
	const baseSignal = options.signal ?? new AbortController().signal;
	const toolTimeoutMs = options.toolTimeoutMs ?? 60_000;
	const maxToolResultChars = options.maxToolResultChars ?? 20_000;
	let lastAssistantText = '';
	let stoppedByTokenLimit = false;

	// 一个 step 表示“一次 LLM 调用 + 可能的一批 tool 执行”。
	// 如果工具执行后还需要模型继续总结，就会进入下一轮 step。
	for (let step = 0; step < maxSteps; step++) {
		// 每轮重新从 registry 取 tools，后续动态 MCP / skill provider 刷新后可以自然生效。
		const tools = registry.toolsFor();
		const completedToolCalls: LLMToolCall[] = [];
		let assistantText = '';

		// 第一段：正常调用已有的 src/chat 流式接口。
		// agent 层只消费归一化事件，不关心底层是 OpenAI / Anthropic / Gemini。
		for await (const event of client.streamChat({
			model: options.model,
			messages,
			tools,
			toolChoice: options.toolChoice,
			temperature: options.temperature,
			topP: options.topP,
			maxTokens: options.maxTokens,
			signal: baseSignal,
			metadata: options.metadata,
		})) {
			if (event.type === 'text_delta') {
				// 文本增量可以立即透传给 UI，保持普通聊天的流式体验。
				assistantText += event.delta;
				options.onTextDelta?.(event.delta);
				continue;
			}

			if (event.type === 'usage') {
				options.onUsage?.(event.usage, step);
				continue;
			}

			if (event.type === 'tool_call_done') {
				// tool_call_delta 只是半截参数，不能执行；只有 done 才表示参数完整。
				completedToolCalls.push(event.toolCall);
				continue;
			}

			if (event.type === 'done') {
				if (event.response.finishReason === 'length') {
					stoppedByTokenLimit = true;
				}
				// 某些 provider 可能只在 done 里给出聚合后的 toolCalls，这里做一次兜底。
				if (completedToolCalls.length === 0 && event.response.toolCalls?.length) {
					completedToolCalls.push(...event.response.toolCalls);
				}
				if (!assistantText && event.response.content) {
					assistantText = event.response.content;
				}
				continue;
			}

			if (event.type === 'error') {
				throw event.error;
			}
		}

		// 第二段：把本轮 assistant 响应写回 messages。
		// 即使它只是发起 tool call，也要保留 toolCalls，下一轮 LLM 才知道这些 tool 结果对应哪次调用。
		const assistantMessage: LLMMessage = {
			role: 'assistant',
			content: assistantText,
			...(completedToolCalls.length ? { toolCalls: completedToolCalls } : {}),
		};
		messages.push(assistantMessage);
		lastAssistantText = assistantText;
		options.onAssistantMessage?.(assistantMessage);

		if (completedToolCalls.length === 0) {
			// 没有工具调用，说明模型已经给出了最终回答，agent loop 可以结束。
			return {
				messages,
				steps: step + 1,
				lastAssistantText: assistantText,
				stoppedByTokenLimit,
			};
		}

		// 这里先按顺序执行，便于先把链路跑通；后续可以对无副作用工具并行化。
		for (const toolCall of completedToolCalls) {
			// 第三段：根据模型给出的 tool name 找到内部完整版 AgentTool。
			// 如果找不到，也要回填一个 tool 结果，让模型有机会修正工具名或换方案。
			const tool = registry.resolve(toolCall.name);
			if (!tool) {
				messages.push({
					role: 'tool',
					toolCallId: toolCall.id,
					content: stringifyToolResult({
						error: `tool_not_found: ${toolCall.name}`,
						retryable: false,
					}),
				});
				continue;
			}

			const args = parseToolArguments(toolCall.arguments);
			// 审批策略在 agent 层判断，不交给 LLM 决定。
			// 真实 destructive/write 工具后续应该接 VS Code UI 让用户确认。
			const requiresApproval =
				tool.approval === 'always' || (tool.approval === 'once' && !approvedOnce.has(tool.name));
			// 先把工具调用通知出去，让 UI 能在审批前就展示“AI 想调用什么工具”。
			options.onToolCall?.(tool, args, toolCall.id, requiresApproval);
			if (requiresApproval) {
				const approved = (await options.onToolStart?.(tool, args, toolCall.id)) ?? false;
				if (!approved) {
					messages.push({
						role: 'tool',
						toolCallId: toolCall.id,
						content: stringifyToolResult({
							error: 'user_denied',
							retryable: false,
						}),
					});
					continue;
				}
				approvedOnce.add(tool.name);
			}

			// ToolCtx 是工具和外界交互的唯一通道。
			// handler 可以通过 stream 把运行日志发出去，但不直接碰 webview。
			const ctx: ToolCtx = {
				signal: baseSignal,
				model: options.model,
				userId: options.userId,
				metadata: options.metadata,
				stream: (chunk) => {
					options.onToolChunk?.(tool, chunk, toolCall.id);
				},
			};

			let result: unknown;
			try {
				// handler 执行结果不会直接展示给 LLM 原始无限长内容，
				// 后面会统一走 truncateForLlm 做长度保护。
				result = await withTimeout(runToolHandler(tool, args, ctx), toolTimeoutMs, baseSignal);
			} catch (error) {
				// 工具失败不要直接打断整个 agent。
				// 回填 error 结构给 LLM，让它决定是否换参数重试。
				result = {
					error: error instanceof Error ? error.message : String(error),
					retryable: false,
				};
			}

			options.onToolResult?.(tool, result, toolCall.id);
			// 第四段：把工具执行结果作为 role:'tool' 消息塞回 messages。
			// 下一轮 streamChat 会带上这些结果，模型才能继续推理或生成最终回复。
			messages.push({
				role: 'tool',
				toolCallId: toolCall.id,
				content: stringifyToolResult(truncateForLlm(result, maxToolResultChars)),
			});
		}
	}

	if (options.returnOnStepLimit) {
		return {
			messages,
			steps: maxSteps,
			lastAssistantText,
			stoppedByStepLimit: true,
			stoppedByTokenLimit,
		};
	}
	throw new Error('agent step limit exceeded');
}

// 不同 provider 可能把 arguments 归一成对象，也可能保留成 JSON 字符串。
// 这里统一转成 handler 能直接消费的对象。
function parseToolArguments(input: LLMToolCall['arguments']): Record<string, unknown> {
	if (typeof input !== 'string') {
		return input;
	}

	const raw = input.trim();
	if (!raw) {
		return {};
	}

	try {
		const parsed = JSON.parse(raw) as unknown;
		// 如果模型传的是数组/字符串这类非对象，也包成 { value }，避免 handler 收到不可扩展类型。
		return isRecord(parsed) ? parsed : { value: parsed };
	} catch {
		// JSON 解析失败时不丢弃原文，方便工具或下一轮模型看到原始参数。
		return { raw };
	}
}

// 执行工具 handler，并兼容两种返回：
// - Promise：普通一次性结果
// - AsyncIterable：流式工具结果，比如 terminal stdout
async function runToolHandler(
	tool: AnyAgentTool,
	args: Record<string, unknown>,
	ctx: ToolCtx,
): Promise<unknown> {
	const output = tool.handler(args, ctx);
	if (!isAsyncIterable(output)) {
		return output;
	}

	const chunks: unknown[] = [];
	for await (const chunk of output) {
		chunks.push(chunk);
		if (typeof chunk === 'string') {
			// 字符串 chunk 同时通过 ctx.stream 发给 UI/终端面板。
			ctx.stream?.(chunk);
		}
	}

	// 如果所有 chunk 都是字符串，就合并成文本结果回填给 LLM。
	if (chunks.every((chunk) => typeof chunk === 'string')) {
		return chunks.join('');
	}

	return chunks;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
	return typeof value === 'object' && value !== null && Symbol.asyncIterator in value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 给工具执行加超时保护。
// 原理：
// 工具可能卡住、网络挂起或命令不退出；agent loop 必须能收敛，否则聊天会一直挂住。
async function withTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	signal: AbortSignal,
): Promise<T> {
	if (signal.aborted) {
		throw new Error('aborted');
	}

	if (!timeoutMs || timeoutMs <= 0) {
		return promise;
	}

	let timeoutId: ReturnType<typeof setTimeout> | undefined;
	const timeoutPromise = new Promise<never>((_, reject) => {
		timeoutId = setTimeout(() => {
			reject(new Error(`tool timeout after ${timeoutMs}ms`));
		}, timeoutMs);
	});

	try {
		return await Promise.race([promise, timeoutPromise]);
	} finally {
		if (timeoutId) {
			clearTimeout(timeoutId);
		}
	}
}

// 控制回填给 LLM 的工具结果长度，避免 stdout / 检索结果过大打爆上下文。
function truncateForLlm(value: unknown, maxChars: number): unknown {
	const serialized = stringifyToolResult(value);
	if (serialized.length <= maxChars) {
		return value;
	}

	return {
		truncated: true,
		originalLength: serialized.length,
		preview: serialized.slice(0, maxChars),
	};
}

// 统一把工具结果 JSON 化。
// 如果结果里有循环引用或不可序列化对象，就返回一个可读的错误结构。
function stringifyToolResult(value: unknown): string {
	try {
		return JSON.stringify(value);
	} catch {
		return JSON.stringify({
			error: 'tool_result_not_serializable',
		});
	}
}
