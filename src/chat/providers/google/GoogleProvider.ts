import {
  GoogleGenerativeAI,
  type Content,
  type FunctionDeclaration,
  type GenerateContentResult,
  type GenerateContentStreamResult,
  type GenerativeModel,
  type Part,
  type Tool as GeminiTool,
  type ToolConfig,
  type UsageMetadata,
} from '@google/generative-ai';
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
 * Google Gemini 协议的 Provider，内部使用 `@google/generative-ai`。
 *
 * 与 OpenAI 的关键差异，全部在本类内部消化：
 *   1. role 只有 user / model（assistant 映射为 model），system 走 systemInstruction；
 *   2. 内容是 parts 数组，工具调用是 functionCall part，工具结果是 functionResponse part；
 *   3. 采样参数放在 generationConfig 里。
 */
export class GoogleProvider extends AbstractLLMProvider {
  readonly providerType: ModelProviderType = ModelProviderType.GOOGLE;
  private readonly genAI: GoogleGenerativeAI;

  constructor(config: ProviderConfig) {
    super(config);
    this.genAI = new GoogleGenerativeAI(config.apiKey ?? 'not-needed');
  }

  // ---------- 非流式 ----------
  async chat(request: LLMChatRequest, modelConfig: ModelConfig): Promise<LLMResponse> {
    try {
      const model = this.buildModel(request, modelConfig);
      const result: GenerateContentResult = await model.generateContent(
        { contents: toGeminiContents(request.messages) },
        { signal: request.signal },
      );
      return this.parseResult(result, modelConfig);
    } catch (err) {
      throw normalizeSdkError(err, this.config.type);
    }
  }

  // ---------- 流式 ----------
  async *streamChat(
    request: LLMChatRequest,
    modelConfig: ModelConfig,
  ): AsyncIterable<LLMStreamEvent> {
    let result: GenerateContentStreamResult;
    try {
      const model = this.buildModel(request, modelConfig);
      result = await model.generateContentStream(
        { contents: toGeminiContents(request.messages) },
        { signal: request.signal },
      );
    } catch (err) {
      yield { type: 'error', error: normalizeSdkError(err, this.config.type) };
      return;
    }

    let contentBuf = '';
    const toolCalls: LLMToolCall[] = [];
    let usage: LLMUsage | undefined;
    let finishReason: LLMFinishReason = 'unknown';

    try {
      for await (const chunk of result.stream) {
        const text = chunk.text();
        if (text) {
          contentBuf += text;
          yield { type: 'text_delta', delta: text };
        }

        // Gemini 的 functionCall 在流里是「整块」到达，直接产出 done。
        const calls = chunk.functionCalls?.() ?? [];
        for (const call of calls) {
          const toolCall: LLMToolCall = {
            id: `call_${toolCalls.length}`,
            type: 'function',
            name: call.name,
            arguments: (call.args as Record<string, unknown>) ?? {},
          };
          toolCalls.push(toolCall);
          yield { type: 'tool_call_done', toolCall };
        }

        const candidate = chunk.candidates?.[0];
        if (candidate?.finishReason) finishReason = mapFinishReason(candidate.finishReason);
        if (chunk.usageMetadata) usage = mapUsage(chunk.usageMetadata);
      }
    } catch (err) {
      yield { type: 'error', error: normalizeSdkError(err, this.config.type) };
      return;
    }

    if (usage) yield { type: 'usage', usage };
    yield {
      type: 'done',
      response: {
        model: modelConfig.model,
        provider: this.config.type,
        content: contentBuf,
        toolCalls: toolCalls.length ? toolCalls : undefined,
        usage,
        finishReason: toolCalls.length && finishReason === 'unknown' ? 'tool_calls' : finishReason,
      },
    };
  }

  // ---------- 模型/入参构造 ----------
  private buildModel(request: LLMChatRequest, modelConfig: ModelConfig): GenerativeModel {
    const { system } = splitSystem(request.messages);

    const tools: GeminiTool[] | undefined = request.tools?.length
      ? [{ functionDeclarations: request.tools.map(toGeminiFunctionDecl) }]
      : undefined;

    const toolConfig = toGeminiToolConfig(request.toolChoice);

    return this.genAI.getGenerativeModel(
      {
        model: resolveModelName(modelConfig),
        systemInstruction: system || undefined,
        tools,
        toolConfig,
        generationConfig: {
          temperature: request.temperature,
          topP: request.topP,
          maxOutputTokens: request.maxTokens,
        },
      },
      {
        baseUrl: this.config.baseUrl || undefined,
        customHeaders: this.config.defaultHeaders,
        timeout: this.config.timeoutMs,
      },
    );
  }

  // ---------- 非流式响应解析 ----------
  private parseResult(result: GenerateContentResult, modelConfig: ModelConfig): LLMResponse {
    const response = result.response;
    const candidate = response.candidates?.[0];

    let content = '';
    try {
      content = response.text();
    } catch {
      content = '';
    }

    const toolCalls: LLMToolCall[] = (response.functionCalls?.() ?? []).map((call, i) => ({
      id: `call_${i}`,
      type: 'function',
      name: call.name,
      arguments: (call.args as Record<string, unknown>) ?? {},
    }));

    return {
      model: modelConfig.model,
      provider: this.config.type,
      content,
      toolCalls: toolCalls.length ? toolCalls : undefined,
      usage: response.usageMetadata ? mapUsage(response.usageMetadata) : undefined,
      finishReason: candidate?.finishReason ? mapFinishReason(candidate.finishReason) : 'unknown',
      raw: response,
    };
  }
}

/* ============================================================
 * 消息 / 工具 转换
 * ============================================================ */

function splitSystem(messages: LLMMessage[]): { system: string } {
  const parts = messages
    .filter((m) => m.role === 'system')
    .map((m) => contentToText(m.content));
  return { system: parts.join('\n\n') };
}

function toGeminiContents(messages: LLMMessage[]): Content[] {
  const contents: Content[] = [];
  for (const msg of messages) {
    if (msg.role === 'system') continue; // 已提到 systemInstruction

    if (msg.role === 'tool') {
      contents.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: msg.name ?? msg.toolCallId ?? 'tool',
              response: { result: contentToText(msg.content) },
            },
          },
        ],
      });
      continue;
    }

    const role: 'user' | 'model' = msg.role === 'assistant' ? 'model' : 'user';
    const parts: Part[] = [];

    // assistant 发起的工具调用 -> functionCall part
    if (msg.role === 'assistant' && msg.toolCalls?.length) {
      const text = contentToText(msg.content);
      if (text) parts.push({ text });
      for (const tc of msg.toolCalls) {
        parts.push({
          functionCall: {
            name: tc.name,
            args: typeof tc.arguments === 'string' ? safeJson(tc.arguments) : tc.arguments,
          },
        });
      }
    } else {
      parts.push(...toGeminiParts(msg.content));
    }

    contents.push({ role, parts });
  }
  return contents;
}

function toGeminiParts(content: LLMMessage['content']): Part[] {
  if (typeof content === 'string') return [{ text: content }];
  return content.map((part) => toGeminiPart(part));
}

function toGeminiPart(part: LLMContentPart): Part {
  if (part.type === 'text') return { text: part.text };
  // 图片：优先用 base64 内联；仅有 url 时降级为文本提示（Gemini 内联需要 base64）。
  if (part.base64) {
    return { inlineData: { mimeType: part.mimeType ?? 'image/png', data: part.base64 } };
  }
  return { text: part.url ? `[image] ${part.url}` : '[image]' };
}

function toGeminiFunctionDecl(tool: LLMTool): FunctionDeclaration {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema as unknown as FunctionDeclaration['parameters'],
  };
}

function toGeminiToolConfig(choice: LLMToolChoice | undefined): ToolConfig | undefined {
  if (choice === undefined) return undefined;
  if (choice === 'auto') return { functionCallingConfig: { mode: 'AUTO' as never } };
  if (choice === 'none') return { functionCallingConfig: { mode: 'NONE' as never } };
  if (choice === 'required') return { functionCallingConfig: { mode: 'ANY' as never } };
  return {
    functionCallingConfig: { mode: 'ANY' as never, allowedFunctionNames: [choice.name] },
  };
}

/* ============================================================
 * 辅助函数
 * ============================================================ */

function safeJson(raw: string): Record<string, unknown> {
  const text = (raw ?? '').trim();
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function mapUsage(u: UsageMetadata): LLMUsage {
  return {
    inputTokens: u.promptTokenCount,
    outputTokens: u.candidatesTokenCount,
    totalTokens: u.totalTokenCount,
  };
}

function mapFinishReason(reason: string): LLMFinishReason {
  switch (reason) {
    case 'STOP':
      return 'stop';
    case 'MAX_TOKENS':
      return 'length';
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
      return 'content_filter';
    default:
      return 'unknown';
  }
}
