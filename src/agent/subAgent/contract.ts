import type { JSONSchema } from '../../chat/basics/tool.js';
import type {
	SubAgentEvidence,
	SubAgentReport,
	SubAgentRunResult,
	SubAgentStatus,
} from './types.js';

export const SUB_AGENT_RESULT_TOOL_NAME = 'submit_sub_agent_result';

/**
 * 子代理结果工具输出模式
 */
export const SUB_AGENT_RESULT_SCHEMA: JSONSchema = {
	type: 'object',
	additionalProperties: false,
	properties: {
		status: {
			type: 'string',
			enum: ['ok', 'partial', 'failed'],
		},
		result: {
			anyOf: [
				{
					type: 'object',
					additionalProperties: false,
					properties: {
						summary: { type: 'string' },
						findings: { type: 'array', items: { type: 'string' } },
						decisions: { type: 'array', items: { type: 'string' } },
						next_steps: { type: 'array', items: { type: 'string' } },
					},
					required: ['summary', 'findings', 'decisions', 'next_steps'],
				},
				{ type: 'null' },
			],
		},
		evidence: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				properties: {
					type: { type: 'string', enum: ['file', 'url', 'log'] },
					ref: { type: 'string' },
					snippet: {
						anyOf: [{ type: 'string', maxLength: 200 }, { type: 'null' }],
					},
				},
				required: ['type', 'ref', 'snippet'],
			},
		},
		meta: {
			type: 'object',
			additionalProperties: false,
			properties: {
				confidence: { type: 'number', minimum: 0, maximum: 1 },
				tokens_used: { type: 'integer', minimum: 0 },
				steps_used: { type: 'integer', minimum: 0 },
				reason: {
					anyOf: [{ type: 'string' }, { type: 'null' }],
				},
			},
			required: ['confidence', 'tokens_used', 'steps_used', 'reason'],
		},
	},
	required: ['status', 'result', 'evidence', 'meta'],
};

type MetaOverrides = {
	tokensUsed?: number;
	stepsUsed?: number;
	reason?: string;
};

/**
 * 解析子代理结果工具输出
 * @param input 子代理结果工具输出
 * @param overrides 元数据覆盖
 * @returns 子代理运行结果
 */
export function parseSubAgentResult(
	input: unknown,
	overrides: MetaOverrides = {},
): SubAgentRunResult {
	if (!isRecord(input)) {
		throw new Error('structured result must be an object');
	}
	assertExactKeys(input, ['status', 'result', 'evidence', 'meta'], 'root');

	const status = parseStatus(input.status);
	const result = input.result === null ? null : parseReport(input.result);
	const evidence = parseEvidence(input.evidence);
	if (!isRecord(input.meta)) {
		throw new Error('meta must be an object');
	}
	assertExactKeys(input.meta, ['confidence', 'tokens_used', 'steps_used', 'reason'], 'meta');

	const confidence = parseBoundedNumber(input.meta.confidence, 'meta.confidence', 0, 1);
	const tokensUsed =
		overrides.tokensUsed ?? parseNonNegativeInteger(input.meta.tokens_used, 'meta.tokens_used');
	const stepsUsed =
		overrides.stepsUsed ?? parseNonNegativeInteger(input.meta.steps_used, 'meta.steps_used');
	const reason = overrides.reason ?? parseOptionalString(input.meta.reason);

	if (status === 'ok' && result === null) {
		throw new Error('result is required when status is ok');
	}
	if (result && !hasMeaningfulResult(result)) {
		throw new Error('result must contain a summary and at least one actionable item');
	}
	if (status === 'ok' && evidence.length === 0) {
		throw new Error('evidence is required when status is ok');
	}
	if (status === 'partial' && result !== null && evidence.length === 0) {
		throw new Error('evidence is required when a partial result is present');
	}
	if (status !== 'ok' && !reason) {
		throw new Error('meta.reason is required when status is not ok');
	}

	return {
		status,
		result,
		evidence,
		meta: {
			confidence,
			tokens_used: tokensUsed,
			steps_used: stepsUsed,
			...(reason ? { reason } : {}),
		},
	};
}

export function parseSubAgentResultJson(
	text: string,
	overrides: MetaOverrides = {},
): SubAgentRunResult {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error('sub-agent returned invalid JSON');
	}
	return parseSubAgentResult(parsed, overrides);
}

export function failedSubAgentResult(
	reason: string,
	meta: Pick<MetaOverrides, 'tokensUsed' | 'stepsUsed'> = {},
): SubAgentRunResult {
	return {
		status: 'failed',
		result: null,
		evidence: [],
		meta: {
			confidence: 0,
			tokens_used: meta.tokensUsed ?? 0,
			steps_used: meta.stepsUsed ?? 0,
			reason,
		},
	};
}

function parseStatus(value: unknown): SubAgentStatus {
	if (value === 'ok' || value === 'partial' || value === 'failed') {
		return value;
	}
	throw new Error('status must be ok, partial, or failed');
}

function parseReport(value: unknown): SubAgentReport {
	if (!isRecord(value)) {
		throw new Error('result must be an object or null');
	}
	assertExactKeys(value, ['summary', 'findings', 'decisions', 'next_steps'], 'result');
	return {
		summary: parseString(value.summary, 'result.summary').trim(),
		findings: parseStringArray(value.findings, 'result.findings'),
		decisions: parseStringArray(value.decisions, 'result.decisions'),
		next_steps: parseStringArray(value.next_steps, 'result.next_steps'),
	};
}

function hasMeaningfulResult(result: SubAgentReport): boolean {
	return (
		Boolean(result.summary) &&
		result.findings.length + result.decisions.length + result.next_steps.length > 0
	);
}

function parseEvidence(value: unknown): SubAgentEvidence[] {
	if (!Array.isArray(value)) {
		throw new Error('evidence must be an array');
	}
	return value.map((item, index) => {
		if (!isRecord(item)) {
			throw new Error(`evidence[${index}] must be an object`);
		}
		assertExactKeys(item, ['type', 'ref', 'snippet'], `evidence[${index}]`);
		if (item.type !== 'file' && item.type !== 'url' && item.type !== 'log') {
			throw new Error(`evidence[${index}].type is invalid`);
		}
		const ref = parseString(item.ref, `evidence[${index}].ref`).trim();
		if (!ref) {
			throw new Error(`evidence[${index}].ref must not be empty`);
		}
		const snippet = parseOptionalString(item.snippet);
		return {
			type: item.type,
			ref,
			...(snippet ? { snippet: snippet.slice(0, 200) } : {}),
		};
	});
}

function parseStringArray(value: unknown, field: string): string[] {
	if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
		throw new Error(`${field} must be a string array`);
	}
	return value.map((item) => item.trim()).filter(Boolean);
}

function parseString(value: unknown, field: string): string {
	if (typeof value !== 'string') {
		throw new Error(`${field} must be a string`);
	}
	return value;
}

function parseOptionalString(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function parseBoundedNumber(value: unknown, field: string, min: number, max: number): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
		throw new Error(`${field} must be between ${min} and ${max}`);
	}
	return value;
}

function parseNonNegativeInteger(value: unknown, field: string): number {
	if (!Number.isInteger(value) || (value as number) < 0) {
		throw new Error(`${field} must be a non-negative integer`);
	}
	return value as number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertExactKeys(
	value: Record<string, unknown>,
	expectedKeys: string[],
	field: string,
): void {
	const actualKeys = Object.keys(value);
	const missing = expectedKeys.filter((key) => !actualKeys.includes(key));
	const extra = actualKeys.filter((key) => !expectedKeys.includes(key));
	if (missing.length || extra.length) {
		throw new Error(
			`${field} has invalid keys; missing=[${missing.join(',')}], extra=[${extra.join(',')}]`,
		);
	}
}
