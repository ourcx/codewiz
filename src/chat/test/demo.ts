/* ============================================================
 * 下面是可直接运行的示例（pnpm demo）
 * ============================================================ */

import 'dotenv/config';

import { defineTool, LLMClient, ModelProviderType, ModelRegistry } from '../index';
import type { ModelConfig, ProviderConfig } from '../index';

function getDeepSeekApiKey(): string {
	const apiKey = process.env.DEEPSEEK_API_KEY ?? process.env.OPENAI_API_KEY;
	if (!apiKey) {
		throw new Error(
			'缺少 API Key，请在 .env 中设置 DEEPSEEK_API_KEY，或临时兼容使用 OPENAI_API_KEY。',
		);
	}

	return apiKey;
}

/**
 * 集中式配置：
 *  - OpenAI / Azure / OpenRouter 天然兼容，直接用 openai_chat_completions。
 *  - Doubao(Ark) / Ollama 若走 OpenAI 兼容端点，同样用 openai_chat_completions，无需新写 Provider。
 *  - Anthropic / Gemini 属非兼容协议，这里先登记配置；放开对应 Provider 后即可使用。
 */
function buildRegistry(): ModelRegistry {
	const providers: ProviderConfig[] = [
		{
			id: 'deepseek-main',
			type: ModelProviderType.OPENAI,
			baseUrl: 'https://api.deepseek.com',
			apiKey: getDeepSeekApiKey(),
			wireApi: 'openai_chat_completions',
		},
	];

	const models: ModelConfig[] = [
		{
			model: 'deepseek-v4-flash',
			providerId: 'deepseek-main',
			capabilities: { streaming: true, toolCalling: true, vision: true },
		},
	];

	return new ModelRegistry(providers, models);
}

async function demo(): Promise<void> {
	const registry = buildRegistry();
	const client = new LLMClient(registry, {
		retry: { maxAttempts: 3 },
		enableFallback: true,
	});

	const messages = LLMClient.buildMessages(
		'你是一个简洁的编程助手。',
		'用一句话解释什么是适配器模式。',
	);

	// 定义一个工具（演示统一 tool schema）
	const weatherTool = defineTool('get_weather', '查询某城市天气', {
		type: 'object',
		properties: {
			city: { type: 'string', description: '城市名' },
		},
		required: ['city'],
	});

	console.log('=== 流式输出（业务层完全不感知底层是哪家模型）===');
	try {
		for await (const event of client.streamChat({
			model: 'deepseek-v4-flash',
			messages,
			tools: [weatherTool],
			temperature: 0.3,
		})) {
			switch (event.type) {
				//// TODO 这个可能要了解一些，工具调用具体是怎么调用？llm 专门在这个字段返回工具的东西？
				case 'text_delta':
					process.stdout.write(event.delta);
					break;
				case 'tool_call_done':
					console.log('\n[工具调用]', event.toolCall.name, event.toolCall.arguments);
					break;
				case 'usage':
					console.log('\n[用量]', event.usage);
					break;
				case 'done':
					console.log('\n[结束]', event.response.finishReason);
					break;
				case 'error':
					console.error('\n[错误]', event.error.code, event.error.message);
					break;
			}
		}
	} catch (err) {
		console.error('调用失败：', err);
	}
}

export { buildRegistry, demo, getDeepSeekApiKey };

if (require.main === module) {
	void demo();
}
