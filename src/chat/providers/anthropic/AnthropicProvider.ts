import Anthropic from '@anthropic-ai/sdk';
import { AbstractLLMProvider } from '../../client/BaseLLMProvider.js';
import { ModelProviderType, type ProviderConfig } from '../../config/providerConfig.js';
import { resolveModelName, type ModelConfig } from '../../config/modelConfig.js';
import type { LLMChatRequest } from '../../basics/request.js';
import { contentToText, type LLMMessage, type LLMToolCall } from '../../basics/message.js';
import type { LLMTool, LLMToolChoice } from '../../basics/tool.js';
import type {
  LLMFinishReason,
  LLMResponse,
  LLMStreamEvent,
  LLMUsage,
} from '../../basics/response.js';
import { normalizeSdkError } from '../../basics/error.js';

const DEFAULT_MAX_TOKENS = 4096;

/**
 * Anthropic Messages 协议的 Provider，内部使用 `@anthropic-ai/sdk`。
 *
 * 与 OpenAI 的三点关键差异，全部在本类内部消化：
 *   1. system 不是普通消息，而是顶层 `system` 字段；
 *   2. content 是 block 数组，工具调用是 `tool_use` block，工具结果是 `tool_result` block；
 *   3. 流式事件是 content_block_delta（text_delta / input_json_delta）。
 */
export class AnthropicProvider extends AbstractLLMProvider {
  readonly providerType: ModelProviderType = ModelProviderType.ANTHROPIC;
  private readonly client: Anthropic;

  constructor(config: ProviderConfig) {
    super(config);
    this.client = new Anthropic({
      apiKey: config.apiKey ?? 'not-needed',
      baseURL: config.baseUrl,
      defaultHeaders: config.defaultHeaders,
      timeout: config.timeoutMs ?? 60_000,
      maxRetries: 0,
    });
  }

  // ---------- 非流式 ----------
  async chat(request: LLMChatRequest, modelConfig: ModelConfig): Promise<LLMResponse> {
    try {
      const msg = await this.client.messages.create(
        { ...this.buildParams(request, modelConfig), stream: false },
        { signal: request.signal },
      );
      return this.parseMessage(msg, modelConfig);
    } catch (err) {
      throw normalizeSdkError(err, this.config.type);
    }
  }

  // ---------- 流式 ----------
  async *streamChat(
    request: LLMChatRequest,
    modelConfig: ModelConfig,
  ): AsyncIterable<LLMStreamEvent> {
    let stream: AsyncIterable<Anthropic.Messages.RawMessageStreamEvent>;
    try {
      stream = (await this.client.messages.create(
        { ...this.buildParams(request, modelConfig), stream: true },
        { signal: request.signal },
      )) as AsyncIterable<Anthropic.Messages.RawMessageStreamEvent>;
    } catch (err) {
      yield { type: 'error', error: normalizeSdkError(err, this.config.type) };
      return;
    }

    let contentBuf = '';
    let usage: LLMUsage | undefined;
    let finishReason: LLMFinishReason = 'unknown';
    let responseId: string | undefined;
    // 按 content block 的 index 累积 tool_use。
    const toolByIndex = new Map<number, { id: string; name: string; args: string }>();

    try {
      for await (const event of stream) {
        switch (event.type) {
          case 'message_start':
            responseId = event.message.id;
            usage = mergeUsage(usage, { inputTokens: event.message.usage?.input_tokens });
            break;

          case 'content_block_start':
            if (event.content_block.type === 'tool_use') {
              toolByIndex.set(event.index, {
                id: event.content_block.id,
                name: event.content_block.name,
                args: '',
              });
            }
            break;

          case 'content_block_delta':
            if (event.delta.type === 'text_delta') {
              contentBuf += event.delta.text;
              yield { type: 'text_delta', delta: event.delta.text };
            } else if (event.delta.type === 'input_json_delta') {
              const entry = toolByIndex.get(event.index);
              if (entry) {
                entry.args += event.delta.partial_json;
                yield {
                  type: 'tool_call_delta',
                  toolCall: {
                    id: entry.id,
                    index: event.index,
                    name: entry.name,
                    argumentsDelta: event.delta.partial_json,
                  },
                };
              }
            }
            break;

          case 'message_delta':
            if (event.delta.stop_reason) {
              finishReason = mapStopReason(event.delta.stop_reason);
            }
            usage = mergeUsage(usage, { outputTokens: event.usage?.output_tokens });
            break;

          default:
            break;
        }
      }
    } catch (err) {
      yield { type: 'error', error: normalizeSdkError(err, this.config.type) };
      return;
    }

    const toolCalls = finalizeTools(toolByIndex);
    for (const call of toolCalls) yield { type: 'tool_call_done', toolCall: call };
    if (usage) yield { type: 'usage', usage: withTotal(usage) };

    yield {
      type: 'done',
      response: {
        id: responseId,
        model: modelConfig.model,
        provider: this.config.type,
        content: contentBuf,
        toolCalls: toolCalls.length ? toolCalls : undefined,
        usage: usage ? withTotal(usage) : undefined,
        finishReason: toolCalls.length && finishReason === 'unknown' ? 'tool_calls' : finishReason,
      },
    };
  }

  // ---------- 入参构造 ----------
  private buildParams(
    request: LLMChatRequest,
    modelConfig: ModelConfig,
  ): Anthropic.Messages.MessageCreateParams {
    const { system, messages } = splitSystem(request.messages);
    const params: Anthropic.Messages.MessageCreateParams = {
      model: resolveModelName(modelConfig),
      max_tokens:
        request.maxTokens ?? modelConfig.capabilities?.maxOutputTokens ?? DEFAULT_MAX_TOKENS,
      messages,
    };
    if (system) params.system = system;
    if (request.temperature !== undefined) params.temperature = request.temperature;
    if (request.topP !== undefined) params.top_p = request.topP;
    if (request.tools?.length) params.tools = request.tools.map(toAnthropicTool);
    if (request.toolChoice !== undefined) {
      const tc = toAnthropicToolChoice(request.toolChoice);
      if (tc) params.tool_choice = tc;
    }
    return params;
  }

  // ---------- 非流式响应解析 ----------
  private parseMessage(msg: Anthropic.Messages.Message, modelConfig: ModelConfig): LLMResponse {
    let content = '';
    const toolCalls: LLMToolCall[] = [];
    for (const block of msg.content) {
      if (block.type === 'text') content += block.text;
      else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id,
          type: 'function',
          name: block.name,
          arguments: (block.input as Record<string, unknown>) ?? {},
        });
      }
    }
    return {
      id: msg.id,
      model: modelConfig.model,
      provider: this.config.type,
      content,
      toolCalls: toolCalls.length ? toolCalls : undefined,
      usage: withTotal({
        inputTokens: msg.usage?.input_tokens,
        outputTokens: msg.usage?.output_tokens,
      }),
      finishReason: msg.stop_reason ? mapStopReason(msg.stop_reason) : 'unknown',
      raw: msg,
    };
  }
}

/* ============================================================
 * 消息 / 工具 转换
 * ============================================================ */

/** 把 system 消息抽出来，其余转成 Anthropic messages。 */
function splitSystem(messages: LLMMessage[]): {
  system: string;
  messages: Anthropic.Messages.MessageParam[];
} {
  const systemParts: string[] = [];
  const out: Anthropic.Messages.MessageParam[] = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      systemParts.push(contentToText(msg.content));
      continue;
    }
    if (msg.role === 'tool') {
      // 工具结果 -> user 消息里的 tool_result block
      out.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: msg.toolCallId ?? '',
            content: contentToText(msg.content),
          },
        ],
      });
      continue;
    }
    if (msg.role === 'assistant' && msg.toolCalls?.length) {
      const blocks: Anthropic.Messages.ContentBlockParam[] = [];
      const text = contentToText(msg.content);
      if (text) blocks.push({ type: 'text', text });
      for (const tc of msg.toolCalls) {
        blocks.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.name,
          input: typeof tc.arguments === 'string' ? safeJson(tc.arguments) : tc.arguments,
        });
      }
      out.push({ role: 'assistant', content: blocks });
      continue;
    }
    // 普通 user / assistant 文本消息
    out.push({ role: msg.role, content: contentToText(msg.content) });
  }

  return { system: systemParts.join('\n\n'), messages: out };
}

function toAnthropicTool(tool: LLMTool): Anthropic.Messages.Tool {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema as Anthropic.Messages.Tool.InputSchema,
  };
}

function toAnthropicToolChoice(
  choice: LLMToolChoice,
): Anthropic.Messages.ToolChoice | undefined {
  if (choice === 'auto') return { type: 'auto' };
  if (choice === 'required') return { type: 'any' };
  if (choice === 'none') return undefined; // Anthropic 无 none，等价于不传 tools 约束
  return { type: 'tool', name: choice.name };
}

/* ============================================================
 * 辅助函数
 * ============================================================ */

function finalizeTools(
  byIndex: Map<number, { id: string; name: string; args: string }>,
): LLMToolCall[] {
  return [...byIndex.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, entry]) => ({
      id: entry.id,
      type: 'function' as const,
      name: entry.name,
      arguments: safeJson(entry.args),
    }));
}

function safeJson(raw: string): Record<string, unknown> {
  const text = (raw ?? '').trim();
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function mergeUsage(base: LLMUsage | undefined, patch: LLMUsage): LLMUsage {
  return {
    inputTokens: patch.inputTokens ?? base?.inputTokens,
    outputTokens: patch.outputTokens ?? base?.outputTokens,
  };
}

function withTotal(usage: LLMUsage): LLMUsage {
  const total =
    usage.inputTokens !== undefined && usage.outputTokens !== undefined
      ? usage.inputTokens + usage.outputTokens
      : usage.totalTokens;
  return { ...usage, totalTokens: total };
}

function mapStopReason(reason: string): LLMFinishReason {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    default:
      return 'unknown';
  }
}
