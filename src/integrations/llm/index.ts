import type { LLMClientOptions } from '../../chat/client/LLMClient.js';
import { LLMClient } from '../../chat/client/LLMClient.js';
import { ModelRegistry } from '../../chat/client/ModelRegistry.js';

import { buildModelConfig, buildProviderConfig, type LLMSettings } from './settings.js';

export * from './settings.js';

// 组合出一个最小可用的 ModelRegistry，供业务侧直接创建 LLMClient。
export function buildModelRegistry(input: Partial<LLMSettings> = {}): ModelRegistry {
	const provider = buildProviderConfig(input);
	const model = buildModelConfig(input, provider.id);
	return new ModelRegistry([provider], [model]);
}

// 对外暴露的便捷入口：业务层不需要手拼 registry，直接拿 client 即可。
export function createLLMClient(
	input: Partial<LLMSettings> = {},
	options: LLMClientOptions = {},
): LLMClient {
	return new LLMClient(buildModelRegistry(input), {
		enableFallback: false,
		...options,
	});
}
