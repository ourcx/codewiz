/**
 * 统一消息结构。
 *
 * 上层业务（消息管线 / Chat / Agent Loop）只使用这里定义的类型，
 * 不关心各家厂商 API 里 message 的具体字段名。
 */

/** 消息角色。tool 表示“工具执行结果”回填给模型。 */
export type LLMRole = 'system' | 'user' | 'assistant' | 'tool';

/** 纯文本内容块。 */
export interface LLMTextPart {
  type: 'text';
  text: string;
}

/** 图片内容块，支持 url 或 base64 两种来源。 */
export interface LLMImagePart {
  type: 'image';
  /** 如 image/png、image/jpeg，base64 时建议填写。 */
  mimeType?: string;
  /** 远程图片地址。 */
  url?: string;
  /** base64 编码（不含 data: 前缀）。 */
  base64?: string;
}

export type LLMContentPart = LLMTextPart | LLMImagePart;

/** 助手发起的一次工具调用（已归一化，与厂商无关）。 */
export interface LLMToolCall {
  /** 调用 id，用于把 tool 结果消息关联回来。 */
  id: string;
  type: 'function';
  name: string;
  /** 解析后的参数对象；流式拼接完成前可能是原始 JSON 字符串。 */
  arguments: Record<string, unknown> | string;
}

/** 统一消息。 
 * 上层业务只使用这里定义的类型，不关心各厂商 API 里 message 的具体字段名。
 * 各厂商在解析失败响应时统一调用 normalizeSdkError。
 * 上层把 prompt 拼接好，形成一个 LLMMessage。
 */
export interface LLMMessage {
  role: LLMRole;
  /** 文本或多模态内容块数组。 */
  content: string | LLMContentPart[];
  /** 可选的名字，部分厂商用于区分工具/函数消息。 */
  name?: string;
  /** 当 role 为 'tool' 时，关联的工具调用 id。 */
  toolCallId?: string;
  /** 当 role 为 'assistant' 且发起工具调用时携带。 */
  toolCalls?: LLMToolCall[];
  /** 透传的业务元数据，不会发送给模型。 */
  metadata?: Record<string, unknown>;
}

/** 把任意 content 归一成纯文本，供只支持字符串的场景使用。 */
export function contentToText(content: LLMMessage['content']): string {
  if (typeof content === 'string') return content;
  return content
    .filter((part): part is LLMTextPart => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

/** 快捷构造函数：文本消息。 */
export function textMessage(role: LLMRole, text: string): LLMMessage {
  return { role, content: text };
}
