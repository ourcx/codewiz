import { describe, expect, it } from 'vitest';

import {
	failedSubAgentResult,
	parseSubAgentResult,
	parseSubAgentResultJson,
} from '../agent/subAgent/contract.js';

const validResult = {
	status: 'ok',
	result: {
		summary: 'Found the authentication entry point.',
		findings: ['JWT validation happens in one module.'],
		decisions: [],
		next_steps: ['Review token expiry handling.'],
	},
	evidence: [
		{
			type: 'file',
			ref: 'src/auth/jwt.ts:42',
			snippet: 'verifyToken(token)',
		},
	],
	meta: {
		confidence: 0.9,
		tokens_used: 1,
		steps_used: 1,
		reason: null,
	},
};

describe('sub-agent return contract', () => {
	it('accepts a valid structured result and applies host-owned metrics', () => {
		const result = parseSubAgentResult(validResult, {
			tokensUsed: 321,
			stepsUsed: 4,
		});

		expect(result.meta.tokens_used).toBe(321);
		expect(result.meta.steps_used).toBe(4);
		expect(result.evidence[0]?.ref).toBe('src/auth/jwt.ts:42');
	});

	it('rejects free-form text', () => {
		expect(() => parseSubAgentResultJson('analysis complete')).toThrow(
			'sub-agent returned invalid JSON',
		);
	});

	it('rejects missing or extra schema fields', () => {
		const { evidence: _evidence, ...missingEvidence } = validResult;
		expect(() => parseSubAgentResult(missingEvidence)).toThrow('missing=[evidence]');
		expect(() =>
			parseSubAgentResult({
				...validResult,
				unexpected: true,
			}),
		).toThrow('extra=[unexpected]');
	});

	it('requires a reason for partial and failed results', () => {
		expect(() =>
			parseSubAgentResult({
				...validResult,
				status: 'partial',
			}),
		).toThrow('meta.reason is required');
	});

	it('rejects silent success without evidence', () => {
		expect(() =>
			parseSubAgentResult({
				...validResult,
				evidence: [],
			}),
		).toThrow('evidence is required when status is ok');
	});

	it('rejects an empty successful result', () => {
		expect(() =>
			parseSubAgentResult({
				...validResult,
				result: {
					summary: ' ',
					findings: [],
					decisions: [],
					next_steps: [],
				},
			}),
		).toThrow('result must contain a summary');
	});

	it('truncates evidence snippets to 200 characters', () => {
		const result = parseSubAgentResult({
			...validResult,
			evidence: [{ type: 'log', ref: 'trace-1', snippet: 'x'.repeat(250) }],
		});

		expect(result.evidence[0]?.snippet).toHaveLength(200);
	});

	it('creates a valid failed result locally', () => {
		expect(failedSubAgentResult('timeout', { tokensUsed: 10, stepsUsed: 2 })).toEqual({
			status: 'failed',
			result: null,
			evidence: [],
			meta: {
				confidence: 0,
				tokens_used: 10,
				steps_used: 2,
				reason: 'timeout',
			},
		});
	});
});
