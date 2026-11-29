import { describe, expect, it } from 'vitest';

import { runAgent } from '../agent/loop.js';
import { ToolRegistry } from '../agent/registry.js';
import { defineAgentTool } from '../agent/tool.js';
import type { LLMClient } from '../chat/client/LLMClient.js';
import { ModelProviderType } from '../chat/config/providerConfig.js';

describe('runAgent step budget', () => {
	it('allows the main AI to continue beyond the legacy eight-step default', async () => {
		const client = createToolCallingClient(10);
		const result = await runAgent(client, createRegistry(), {
			model: 'test-model',
			messages: [{ role: 'user', content: 'finish the task' }],
			maxSteps: null,
		});

		expect(result.steps).toBe(11);
		expect(result.lastAssistantText).toBe('finished');
		expect(result.stoppedByStepLimit).toBeUndefined();
	});

	it('retains explicit numeric limits for bounded non-main workflows', async () => {
		const result = await runAgent(createToolCallingClient(10), createRegistry(), {
			model: 'test-model',
			messages: [{ role: 'user', content: 'bounded task' }],
			maxSteps: 2,
			returnOnStepLimit: true,
		});

		expect(result.steps).toBe(2);
		expect(result.stoppedByStepLimit).toBe(true);
	});
});

function createRegistry(): ToolRegistry {
	const registry = new ToolRegistry();
	registry.register(
		defineAgentTool<{ value: number }>({
			name: 'test_read',
			category: 'builtin',
			sideEffect: 'none',
			approval: 'never',
			inputSchema: {
				type: 'object',
				properties: { value: { type: 'number' } },
				required: ['value'],
			},
			handler: async ({ value }) => ({ value }),
		}),
	);
	return registry;
}

function createToolCallingClient(toolSteps: number): LLMClient {
	let callCount = 0;
	return {
		async *streamChat() {
			callCount += 1;
			if (callCount <= toolSteps) {
				yield {
					type: 'tool_call_done' as const,
					toolCall: {
						id: `call-${callCount}`,
						type: 'function' as const,
						name: 'test_read',
						arguments: { value: callCount },
					},
				};
				yield {
					type: 'done' as const,
					response: {
						model: 'test-model',
						provider: ModelProviderType.OPENAI,
						content: '',
						finishReason: 'tool_calls' as const,
					},
				};
				return;
			}

			yield { type: 'text_delta' as const, delta: 'finished' };
			yield {
				type: 'done' as const,
				response: {
					model: 'test-model',
					provider: ModelProviderType.OPENAI,
					content: 'finished',
					finishReason: 'stop' as const,
				},
			};
		},
	} as unknown as LLMClient;
}
