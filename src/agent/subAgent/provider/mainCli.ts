import {
	LLMError,
	type LLMClient,
	type LLMMessage,
	type LLMTool,
	type LLMUsage,
} from '../../../chat/index.js';
import { runAgent } from '../../loop.js';
import { ToolRegistry } from '../../registry.js';
import { isReadOnlyWorkspaceCommand } from '../../terminal/commandGuard.js';
import {
	createLLMClient,
	normalizeLLMSettings,
	type LLMSettings,
} from '../../../integrations/llm/index.js';
import { DEFAULT_TIMEOUT_MS } from '../../../integrations/constant.js';
import { telemetry } from '../../../integrations/telemetry/index.js';
import { buildSubAgentPrompt, type SubAgentTextLimits } from '../common.js';
import {
	failedSubAgentResult,
	parseSubAgentResult,
	SUB_AGENT_RESULT_SCHEMA,
	SUB_AGENT_RESULT_TOOL_NAME,
} from '../contract.js';
import { enforceEvidenceProvenance, EvidenceLedger } from '../evidence.js';
import type { AnyAgentTool } from '../../tool.js';
import type { SubAgentProvider, SubAgentRunRequest, SubAgentRunResult } from '../types.js';

/**
 * 主 AI 子代理提供器
 * 用于运行主 AI 组成的子代理
 * 根据当前使用的 ai 来选择子代理
 */
export class MainAiSubAgentProvider implements SubAgentProvider {
	readonly id = 'main-ai';
	readonly label = '主 AI';

	constructor(
		private readonly getTimeoutMs: () => number = () => DEFAULT_TIMEOUT_MS,
		private readonly getToolRegistry: () => ToolRegistry | undefined = () => undefined,
		private readonly getLLMSettings: () =>
			Partial<LLMSettings> | Promise<Partial<LLMSettings>> = () => ({}),
	) {}

	async run(request: SubAgentRunRequest): Promise<SubAgentRunResult> {
		const workspaceRoot = request.sharedContext.workspaceRoot ?? process.cwd();
		const baseSettings = await this.getLLMSettings();
		const settings = normalizeLLMSettings({
			...baseSettings,
			model: request.model ?? request.sharedContext.model ?? baseSettings.model,
		});
		const maxSteps = settings.codewizSettings.subAgentMaxSteps;
		const textLimits = getTextLimits(settings);
		const evidenceLedger = new EvidenceLedger(request);

		const chatId = crypto.randomUUID();
		// 创建 LLM 客户端
		const client = createLLMClient(settings, {
			enableFallback: settings.enableFallback,
			retry: {
				onRetry: (err, attempt, delayMs) => {
					telemetry.track(
						'llm.retry',
						{ code: err instanceof LLMError ? err.code : 'UNKNOWN', attempt, delayMs },
						{ chatId },
					);
				},
			},
		});

		// 客户端控制
		let timedOut = false;
		let tokensUsed = 0;
		let stepsUsed = 0;
		const abortController = new AbortController();
		const abortFromParent = () => abortController.abort(request.signal.reason);
		const timeoutMs = Math.max(
			30_000,
			settings.codewizSettings.defaultTimeoutMs || this.getTimeoutMs(),
		);
		const timer = setTimeout(() => {
			timedOut = true;
			abortController.abort(new Error('main-ai sub-agent timed out'));
		}, timeoutMs);

		//取消会话时，需要清除定时器，否则定时器会继续运行
		if (request.signal.aborted) {
			clearTimeout(timer);
			return failedSubAgentResult('主 AI 子代理已取消。');
		}

		request.signal.addEventListener('abort', abortFromParent, { once: true });
		try {
			const initialMessages = buildMainAiSubAgentMessages(request, maxSteps, textLimits);
			const explorationBudget = Math.max(0, maxSteps - 1);
			let messages = initialMessages;
			let stoppedByStepLimit = false;
			let stoppedByTokenLimit = false;

			if (explorationBudget > 0) {
				const exploration = await runAgent(client, this.buildChildToolRegistry(), {
					model: settings.model,
					messages: initialMessages,
					signal: abortController.signal,
					metadata: {
						source: 'codeWiz.subAgent.main-ai.explore',
						chatId,
						permissionMode: request.permissionMode,
						workspaceRoot,
						subAgentDepth: request.recursionDepth ?? 1,
					},
					maxSteps: explorationBudget,
					returnOnStepLimit: true,
					maxToolResultChars: settings.codewizSettings.maxOutputChars,
					onTextDelta: (delta) => {
						request.onChunk?.(delta);
					},
					onToolCall: (tool, args) => {
						evidenceLedger.record({ tool: tool.name, args });
					},
					onToolStart: (tool, args) => {
						const authorized = isAuthorizedChildTool(tool, args, workspaceRoot);
						telemetry.track(
							'sub_agent.tool.approval',
							{
								provider: this.id,
								tool: tool.name,
								category: tool.category,
								autoApproved: authorized,
							},
							{ chatId },
						);
						return authorized;
					},
					onToolChunk: (_tool, chunk) => {
						request.onChunk?.(chunk);
					},
					onToolResult: (tool, result) => {
						evidenceLedger.record({ tool: tool.name, result });
						telemetry.track(
							'sub_agent.tool.result',
							{
								provider: this.id,
								tool: tool.name,
								category: tool.category,
								resultChars: JSON.stringify(result).length,
							},
							{ chatId },
						);
					},
					onUsage: (usage, step) => {
						tokensUsed += usageTokens(usage);
						telemetry.track(
							'llm.usage',
							{
								inputTokens: usage.inputTokens,
								outputTokens: usage.outputTokens,
								step,
								source: 'sub_agent.main-ai.explore',
							},
							{ chatId },
						);
					},
				});
				messages = exploration.messages;
				stepsUsed += exploration.steps;
				stoppedByStepLimit = exploration.stoppedByStepLimit ?? false;
				stoppedByTokenLimit = exploration.stoppedByTokenLimit ?? false;
			}
			const budgetReason = stoppedByStepLimit
				? 'exploration step limit reached'
				: stoppedByTokenLimit
					? 'model token limit reached'
					: undefined;

			const finalized = await requestStructuredResult(client, {
				model: settings.model,
				messages,
				signal: abortController.signal,
				chatId,
				budgetReason,
				maxResultChars: settings.codewizSettings.maxReportChars,
			});
			tokensUsed += usageTokens(finalized.usage);
			stepsUsed += 1;

			const structuredResult = parseSubAgentResult(finalized.payload, {
				tokensUsed,
				stepsUsed,
			});
			if (budgetReason && structuredResult.status === 'ok') {
				return enforceEvidenceProvenance(
					{
						...structuredResult,
						status: 'partial',
						meta: {
							...structuredResult.meta,
							reason: budgetReason,
						},
					},
					evidenceLedger,
					workspaceRoot,
				);
			}
			return enforceEvidenceProvenance(structuredResult, evidenceLedger, workspaceRoot);
		} catch (error) {
			const abortedByUser = request.signal.aborted && !timedOut;
			const message = error instanceof Error ? error.message : String(error);
			telemetry.track(
				'sub_agent.error',
				{
					provider: this.id,
					code: error instanceof LLMError ? error.code : 'UNKNOWN',
					timedOut,
					aborted: abortedByUser,
				},
				{ chatId },
			);

			return failedSubAgentResult(
				timedOut
					? `主 AI 子代理执行超时（${timeoutMs}ms）。`
					: abortedByUser
						? '主 AI 子代理已取消。'
						: `主 AI 子代理执行失败：${message}`,
				{ tokensUsed, stepsUsed },
			);
		} finally {
			clearTimeout(timer);
			request.signal.removeEventListener('abort', abortFromParent);
		}
	}

	// 构建子代理工具注册表
	private buildChildToolRegistry(): ToolRegistry {
		const registry = new ToolRegistry();
		const parentRegistry = this.getToolRegistry();
		for (const tool of parentRegistry?.all() ?? []) {
			if (isAllowedChildTool(tool)) {
				registry.register(tool);
			}
		}
		return registry;
	}
}

// 过滤掉 sub_agent 类型的工具
function isAllowedChildTool(tool: AnyAgentTool): boolean {
	return (
		tool.category !== 'sub_agent' &&
		(tool.category === 'terminal' || tool.sideEffect === 'none' || tool.sideEffect === 'read')
	);
}

function isAuthorizedChildTool(
	tool: AnyAgentTool,
	args: Record<string, unknown>,
	workspaceRoot: string,
): boolean {
	if (tool.category !== 'terminal') {
		return tool.sideEffect === 'none' || tool.sideEffect === 'read';
	}
	const command = typeof args.command === 'string' ? args.command : '';
	const cwd = typeof args.cwd === 'string' ? args.cwd : '.';
	return isReadOnlyWorkspaceCommand(command, cwd, workspaceRoot);
}

function buildMainAiSubAgentMessages(
	request: SubAgentRunRequest,
	maxSteps: number,
	textLimits: SubAgentTextLimits,
): LLMMessage[] {
	return [
		{
			role: 'system',
			content: [
				'You are the main-ai sub-agent inside codeWiz.',
				'You may use the available non-sub-agent tools to gather evidence, but you must not keep exploring indefinitely.',
				'Never spawn another sub-agent and never attempt a tool outside the supplied allowlist.',
				'Only cite evidence that appears in tool output or the shared input context.',
				`You have at most ${maxSteps - 1} exploration steps before a separate structured-output step.`,
				'If evidence is incomplete, state the gap clearly instead of calling more tools.',
				'The final response will be collected through a forced structured-output tool.',
				'禁止使用表情包，中文回答',
			].join('\n'),
		},
		{
			role: 'user',
			content: buildSubAgentPrompt(request, textLimits),
		},
	];
}

function getTextLimits(settings: LLMSettings): SubAgentTextLimits {
	return {
		maxContextChars: settings.codewizSettings.maxContextChars,
		maxMessageChars: settings.codewizSettings.maxMessageChars,
		maxReportChars: settings.codewizSettings.maxReportChars,
	};
}

const RESULT_TOOL: LLMTool = {
	type: 'function',
	name: SUB_AGENT_RESULT_TOOL_NAME,
	description: 'Submit the final structured result to the parent agent.',
	strict: true,
	inputSchema: SUB_AGENT_RESULT_SCHEMA,
};

async function requestStructuredResult(
	client: LLMClient,
	options: {
		model: string;
		messages: LLMMessage[];
		signal: AbortSignal;
		chatId: string;
		budgetReason?: string;
		maxResultChars: number;
	},
): Promise<{ payload: unknown; usage?: LLMUsage }> {
	const response = await client.chat({
		model: options.model,
		messages: [
			...options.messages,
			{
				role: 'user',
				content: [
					'Submit the final result now by calling submit_sub_agent_result.',
					'Do not return free text.',
					'Use status="partial" and provide meta.reason when exploration was incomplete.',
					'Set optional evidence.snippet and meta.reason to null when they do not apply.',
					'Before submitting, self-check that an ok result is non-empty and has at least one verified evidence item.',
					options.budgetReason
						? `The exploration budget was exhausted (${options.budgetReason}), so status must be "partial" or "failed".`
						: '',
					'meta.tokens_used and meta.steps_used may be 0; the host will replace them with measured values.',
				]
					.filter(Boolean)
					.join('\n'),
			},
		],
		tools: [RESULT_TOOL],
		toolChoice: { type: 'function', name: SUB_AGENT_RESULT_TOOL_NAME },
		signal: options.signal,
		metadata: {
			source: 'codeWiz.subAgent.main-ai.finalize',
			chatId: options.chatId,
		},
	});
	const call = response.toolCalls?.find((item) => item.name === SUB_AGENT_RESULT_TOOL_NAME);
	if (!call) {
		throw new Error('model did not return the required structured result tool call');
	}
	const serializedArguments =
		typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments);
	if (serializedArguments.length > options.maxResultChars) {
		throw new Error(`structured result exceeds ${options.maxResultChars} characters`);
	}
	return {
		payload:
			typeof call.arguments === 'string' ? parseToolArguments(call.arguments) : call.arguments,
		usage: response.usage,
	};
}

function parseToolArguments(value: string): unknown {
	try {
		return JSON.parse(value);
	} catch {
		throw new Error('structured result tool arguments are invalid JSON');
	}
}

function usageTokens(usage: LLMUsage | undefined): number {
	return usage?.totalTokens ?? (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
}
