/**
 * 统一工具（function calling）定义。
 *
 * 各家厂商对工具定义的字段命名不同：
 *   - OpenAI:    tools[].function.{name, description, parameters}
 *   - Anthropic: tools[].{name, description, input_schema}
 *   - Gemini:    tools[].functionDeclarations[].{name, description, parameters}
 * 这里统一成 LLMTool，由各 Provider 负责翻译。
 */
export interface LLMTool {
	type: 'function';
	name: string;
	description?: string;
	/** Provider 支持时启用严格 schema 校验。 */
	strict?: boolean;
	/** JSON Schema，描述入参结构。 */
	inputSchema: JSONSchema;
}

/** 极简 JSON Schema 类型（够用即可，避免引第三方依赖）。 */
export interface JSONSchema {
	type?: string;
	description?: string;
	properties?: Record<string, JSONSchema>;
	items?: JSONSchema;
	required?: string[];
	enum?: unknown[];
	[key: string]: unknown;
}

/** 工具选择策略。 */
export type LLMToolChoice = 'auto' | 'none' | 'required' | { type: 'function'; name: string };

/** 便捷构造函数。 */
export function defineTool(name: string, description: string, inputSchema: JSONSchema): LLMTool {
	return { type: 'function', name, description, inputSchema };
}
