import { afterEach, describe, expect, it } from 'vitest';

import { buildRegistry, getDeepSeekApiKey } from './demo';

const originalEnv = {
	DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
	OPENAI_API_KEY: process.env.OPENAI_API_KEY,
};

afterEach(() => {
	if (originalEnv.DEEPSEEK_API_KEY === undefined) {
		delete process.env.DEEPSEEK_API_KEY;
	} else {
		process.env.DEEPSEEK_API_KEY = originalEnv.DEEPSEEK_API_KEY;
	}

	if (originalEnv.OPENAI_API_KEY === undefined) {
		delete process.env.OPENAI_API_KEY;
	} else {
		process.env.OPENAI_API_KEY = originalEnv.OPENAI_API_KEY;
	}
});

describe('chat demo config', () => {
	it('prefers DEEPSEEK_API_KEY over OPENAI_API_KEY', () => {
		process.env.DEEPSEEK_API_KEY = 'deepseek-key';
		process.env.OPENAI_API_KEY = 'openai-key';

		expect(getDeepSeekApiKey()).toBe('deepseek-key');
	});

	it('falls back to OPENAI_API_KEY when DEEPSEEK_API_KEY is absent', () => {
		delete process.env.DEEPSEEK_API_KEY;
		process.env.OPENAI_API_KEY = 'openai-key';

		expect(getDeepSeekApiKey()).toBe('openai-key');
	});

	it('throws a clear error when both env vars are missing', () => {
		delete process.env.DEEPSEEK_API_KEY;
		delete process.env.OPENAI_API_KEY;

		expect(() => getDeepSeekApiKey()).toThrowError('缺少 API Key');
	});

	it('builds a registry with the expected deepseek model and provider', () => {
		process.env.DEEPSEEK_API_KEY = 'deepseek-key';
		delete process.env.OPENAI_API_KEY;

		const registry = buildRegistry();
		const model = registry.getModel('deepseek-v4-flash');
		const provider = registry.getProvider(model.providerId);

		expect(model.providerId).toBe('deepseek-main');
		expect(provider.baseUrl).toBe('https://api.deepseek.com');
		expect(provider.apiKey).toBe('deepseek-key');
		expect(provider.wireApi).toBe('openai_chat_completions');
	});
});
