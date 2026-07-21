import { defineAgentTool } from '../tool.js';

// 最小内置工具：只用于验证 AgentToolLayer 的注册、tool_call、handler、结果回填链路。
export function makeBuiltinEchoTool() {
	return defineAgentTool<{ text: string }, { text: string }>({
		// 某些模型服务要求 tool name 只能包含字母/数字/下划线/短横线，
		// 这里避免使用 builtin.echo 这种带点号的命名。
		// 工具归类由 category 负责，不依赖名字里的命名空间分隔符。
		name: 'builtin_echo',
		description: 'Echo back the input text. Use this only to verify tool calling works.',
		inputSchema: {
			type: 'object',
			properties: {
				text: {
					type: 'string',
					description: 'Text to echo back.',
				},
			},
			required: ['text'],
		},
		category: 'builtin',
		sideEffect: 'none',
		approval: 'always',
		// echo 不做任何副作用，只把模型传进来的 text 原样返回。
		// 这里仍然要求审批，是为了让“工具审批 UI -> 用户确认 -> 继续执行”的整条链路可以立刻验证。
		handler: async (args) => ({
			text: args.text,
		}),
	});
}
