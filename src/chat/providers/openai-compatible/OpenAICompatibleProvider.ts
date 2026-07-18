import OpenAI from 'openai';
import { AbstractLLMProvider } from '../../client/BaseLLMProvider.js';
import { ModelProviderType, type ProviderConfig } from '../../config/providerConfig.js';
import { resolveModelName, type ModelConfig } from '../../config/modelConfig.js';
import type { LLMChatRequest } from '../../basics/request.js';
import {
  contentToText,
  type LLMContentPart,
  type LLMMessage,
  type LLMToolCall,
} from '../../basics/message.js';
import type { LLMTool, LLMToolChoice } from '../../basics/tool.js';
import type {
  LLMFinishReason,
  LLMResponse,
  LLMStreamEvent,
  LLMUsage,
} from '../../basics/response.js';
import { normalizeSdkError } from '../../basics/error.js';

/**
 * OpenAI Chat Completions 协议的 Provider，内部使用 `openai` 官方 SDK。
 * 同时服务于所有“OpenAI 兼容”的后端：OpenAI / Azure / OpenRouter /
 * Doubao-Ark 兼容端点 / Ollama 的 /v1 兼容模式等——差异全部通过 ProviderConfig 表达。
 *
 * HTTP 请求、SSE 解析、超时、连接复用都交给 SDK；本类只负责协议翻译。
 */
export class OpenAICompatibleProvider extends AbstractLLMProvider {
  readonly providerType: ModelProviderType = ModelProviderType.OPENAI;
  private readonly client: OpenAI;

  constructor(config: ProviderConfig) {
    super(config);
    this.client = new OpenAI({
      // Ollama 等本地服务可能不需要 key，SDK 要求非空，这里给个占位。
      apiKey: config.apiKey ?? 'not-needed',
      baseURL: config.baseUrl,
      defaultHeaders: config.defaultHeaders,
      timeout: config.timeoutMs ?? 60_000,
      maxRetries: 0, // 重试交给上层 withRetry 统一控制
    });
  }

  // ---------- 非流式 ----------
  async chat(request: LLMChatRequest, modelConfig: ModelConfig): Promise<LLMResponse> {
    try {
      const completion = await this.client.chat.completions.create(
        { ...this.buildParams(request, modelConfig), stream: false },
        { signal: request.signal },
      );
      return this.parseCompletion(completion, modelConfig);
    } catch (err) {
      throw normalizeSdkError(err, this.config.type);
    }
  }

  // ---------- 流式 ----------
  async *streamChat(
    request: LLMChatRequest,
    modelConfig: ModelConfig,
  ): AsyncIterable<LLMStreamEvent> {
    let stream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>;
    try {
      stream = (await this.client.chat.completions.create(
        {
          ...this.buildParams(request, modelConfig),
          stream: true,
          stream_options: { include_usage: true },
        },
        { signal: request.signal },
      )) as AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>;
    } catch (err) {
      yield { type: 'error', error: normalizeSdkError(err, this.config.type) };
      return;
    }

    let contentBuf = '';
    const toolAcc = new ToolCallAccumulator();
    let usage: LLMUsage | undefined;
    let finishReason: LLMFinishReason = 'unknown';
    let responseId: string | undefined;

    try {
      for await (const chunk of stream) {
        if (chunk.id) responseId = chunk.id;
        if (chunk.usage) usage = mapUsage(chunk.usage);

        const choice = chunk.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta ?? {};

        // 1) 文本增量
        if (typeof delta.content === 'string' && delta.content.length > 0) {
          contentBuf += delta.content;
          yield { type: 'text_delta', delta: delta.content };
        }

        // 2) 工具调用增量（按 index 拼接 arguments 字符串）
        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            toolAcc.push(tc);
            yield {
              type: 'tool_call_delta',
              toolCall: {
                id: toolAcc.idOf(tc.index ?? 0),
                index: tc.index,
                name: tc.function?.name,
                argumentsDelta: tc.function?.arguments,
              },
            };
          }
        }

        // 3) 结束原因
        if (choice.finish_reason) finishReason = mapFinishReason(choice.finish_reason);
      }
    } catch (err) {
      yield { type: 'error', error: normalizeSdkError(err, this.config.type) };
      return;
    }

    const toolCalls = toolAcc.finalize();
    for (const call of toolCalls) yield { type: 'tool_call_done', toolCall: call };
    if (usage) yield { type: 'usage', usage };

    yield {
      type: 'done',
      response: {
        id: responseId,
        model: modelConfig.model,
        provider: this.config.type,
        content: contentBuf,
        toolCalls: toolCalls.length ? toolCalls : undefined,
        usage,
        finishReason: toolCalls.length && finishReason === 'unknown' ? 'tool_calls' : finishReason,
      },
    };
  }

  // ---------- 入参构造 ----------
  private buildParams(
    request: LLMChatRequest,
    modelConfig: ModelConfig,
  ): OpenAI.Chat.Completions.ChatCompletionCreateParams {
    const params: OpenAI.Chat.Completions.ChatCompletionCreateParams = {
      model: resolveModelName(modelConfig),
      messages: request.messages.map(toOpenAIMessage),
    };
    if (request.temperature !== undefined) params.temperature = request.temperature;
    if (request.topP !== undefined) params.top_p = request.topP;
    if (request.maxTokens !== undefined) params.max_tokens = request.maxTokens;
    if (request.tools?.length) params.tools = request.tools.map(toOpenAITool);
    if (request.toolChoice !== undefined) params.tool_choice = toOpenAIToolChoice(request.toolChoice);
    return params;
  }

  // ---------- 非流式响应解析 ----------
  private parseCompletion(
    json: OpenAI.Chat.Completions.ChatCompletion,
    modelConfig: ModelConfig,
  ): LLMResponse {
    const choice = json.choices?.[0];
    const message = choice?.message;
    const toolCalls = (message?.tool_calls ?? [])
      .filter((tc): tc is OpenAI.Chat.Completions.ChatCompletionMessageFunctionToolCall => tc.type === 'function')
      .map(fromOpenAIToolCall);

    return {
      id: json.id,
      model: modelConfig.model,
      provider: this.config.type,
      content: message?.content ?? '',
      toolCalls: toolCalls.length ? toolCalls : undefined,
      usage: json.usage ? mapUsage(json.usage) : undefined,
      finishReason: choice?.finish_reason ? mapFinishReason(choice.finish_reason) : 'unknown',
      raw: json,
    };
  }
}

/* ============================================================
 * 消息 / 工具 格式转换（统一结构 <-> OpenAI SDK 结构）
 * ============================================================ */

function toOpenAIMessage(msg: LLMMessage): OpenAI.Chat.Completions.ChatCompletionMessageParam {
  switch (msg.role) {
    case 'system':
      return { role: 'system', content: contentToText(msg.content) };

    case 'user':
      return { role: 'user', content: toUserContent(msg.content) };

    case 'assistant': {
      const out: OpenAI.Chat.Completions.ChatCompletionAssistantMessageParam = {
        role: 'assistant',
        content: contentToText(msg.content) || null,
      };
      if (msg.toolCalls?.length) {
        out.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments),
          },
        }));
      }
      return out;
    }

    case 'tool':
      return {
        role: 'tool',
        content: contentToText(msg.content),
        tool_call_id: msg.toolCallId ?? '',
      };
  }
}

/** user 消息支持多模态（文本 + 图片）。 */
function toUserContent(
  content: LLMMessage['content'],
): string | OpenAI.Chat.Completions.ChatCompletionContentPart[] {
  if (typeof content === 'string') return content;
  const parts = content.map(toOpenAIContentPart);
  // 全文本时退化为字符串，兼容更多后端。
  if (content.every((p) => p.type === 'text')) return contentToText(content);
  return parts;
}

function toOpenAIContentPart(
  part: LLMContentPart,
): OpenAI.Chat.Completions.ChatCompletionContentPart {
  if (part.type === 'text') return { type: 'text', text: part.text };
  const url = part.url ?? `data:${part.mimeType ?? 'image/png'};base64,${part.base64 ?? ''}`;
  return { type: 'image_url', image_url: { url } };
}

function toOpenAITool(tool: LLMTool): OpenAI.Chat.Completions.ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema as Record<string, unknown>,
    },
  };
}

function toOpenAIToolChoice(
  choice: LLMToolChoice,
): OpenAI.Chat.Completions.ChatCompletionToolChoiceOption {
  if (choice === 'auto' || choice === 'none' || choice === 'required') return choice;
  return { type: 'function', function: { name: choice.name } };
}

function fromOpenAIToolCall(
  tc: OpenAI.Chat.Completions.ChatCompletionMessageFunctionToolCall,
): LLMToolCall {
  return {
    id: tc.id,
    type: 'function',
    name: tc.function.name,
    arguments: safeParseArgs(tc.function.arguments),
  };
}

/* ============================================================
 * 流式工具调用累积器
 *
 * OpenAI 流式里一次工具调用的 arguments 分多个 chunk 送来，用 index 标识第几个调用。
 * 这里按 index 拼接 name / arguments，流结束时统一 JSON.parse。
 * ============================================================ */
class ToolCallAccumulator {
  private readonly byIndex = new Map<number, { id: string; name: string; args: string }>();

  push(delta: {
    index?: number;
    id?: string;
    function?: { name?: string; arguments?: string };
  }): void {
    const index = delta.index ?? 0;
    const entry = this.byIndex.get(index) ?? { id: '', name: '', args: '' };
    if (delta.id) entry.id = delta.id;
    if (delta.function?.name) entry.name = delta.function.name;
    if (delta.function?.arguments) entry.args += delta.function.arguments;
    this.byIndex.set(index, entry);
  }

  idOf(index: number): string {
    return this.byIndex.get(index)?.id ?? `call_${index}`;
  }

  finalize(): LLMToolCall[] {
    return [...this.byIndex.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, entry]) => ({
        id: entry.id || `call_${index}`,
        type: 'function' as const,
        name: entry.name,
        arguments: safeParseArgs(entry.args),
      }));
  }
}

/* ============================================================
 * 辅助函数
 * ============================================================ */

function safeParseArgs(raw: string): Record<string, unknown> | string {
  const text = (raw ?? '').trim();
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return raw;
  }
}

function mapUsage(u: OpenAI.Completions.CompletionUsage): LLMUsage {
  return {
    inputTokens: u.prompt_tokens,
    outputTokens: u.completion_tokens,
    totalTokens: u.total_tokens,
  };
}

function mapFinishReason(reason: string): LLMFinishReason {
  switch (reason) {
    case 'stop':
      return 'stop';
    case 'length':
      return 'length';
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'unknown';
  }
}

// 供离线测试引用。
export const __internals = { ToolCallAccumulator, safeParseArgs, mapFinishReason };
