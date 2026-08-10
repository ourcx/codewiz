import { LLMError, type LLMMessage } from '../../../chat/index.js';
import { runAgent } from '../../loop.js';
import { ToolRegistry } from '../../registry.js';
import {
	createLLMClient,
	normalizeLLMSettings,
	type LLMSettings,
} from '../../../integrations/llm/index.js';
import { telemetry } from '../../../integrations/telemetry/index.js';
import { buildSubAgentPrompt } from '../common.js';
import { DEFAULT_TIMEOUT_MS, MAIN_AI_SUB_AGENT_MAX_STEPS, MAX_REPORT_CHARS } from '../constant.js';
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
		let report = '';
		let timedOut = false;
		const abortController = new AbortController();
		const abortFromParent = () => abortController.abort(request.signal.reason);
		const timeoutMs = Math.max(30_000, this.getTimeoutMs());
		const timer = setTimeout(() => {
			timedOut = true;
			abortController.abort(new Error('main-ai sub-agent timed out'));
		}, timeoutMs);

		//取消会话时，需要清除定时器，否则定时器会继续运行
		if (request.signal.aborted) {
			clearTimeout(timer);
			return {
				ok: false,
				exitCode: 130,
				timedOut: false,
				permissionMode: request.permissionMode,
				workspaceRoot,
				report: '主 AI 子代理已取消。',
			};
		}

		request.signal.addEventListener('abort', abortFromParent, { once: true });
		try {
			// 运行子代理
			const result = await runAgent(client, this.buildChildToolRegistry(), {
				model: settings.model,
				messages: buildMainAiSubAgentMessages(request),
				signal: abortController.signal,
				metadata: {
					source: 'codeWiz.subAgent.main-ai',
					chatId,
					permissionMode: request.permissionMode,
					workspaceRoot,
				},
				maxSteps: MAIN_AI_SUB_AGENT_MAX_STEPS,
				onTextDelta: (delta) => {
					report = appendTruncated(report, delta, MAX_REPORT_CHARS);
					request.onChunk?.(delta);
				},
				onToolStart: (tool) => {
					telemetry.track(
						'sub_agent.tool.approval',
						{
							provider: this.id,
							tool: tool.name,
							category: tool.category,
							autoApproved: true,
						},
						{ chatId },
					);
					return true;
				},
				onToolChunk: (_tool, chunk) => {
					request.onChunk?.(chunk);
				},
				onToolResult: (tool, result) => {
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
					telemetry.track(
						'llm.usage',
						{
							inputTokens: usage.inputTokens,
							outputTokens: usage.outputTokens,
							step,
							source: 'sub_agent.main-ai',
						},
						{ chatId },
					);
				},
				// 部分日志和一些能力
			});
			// 追加子代理的最后一条文本到报告中
			report = report.trim()
				? report
				: appendTruncated('', result.lastAssistantText, MAX_REPORT_CHARS);

			// 返回结果
			return {
				ok: true,
				exitCode: 0,
				timedOut: false,
				permissionMode: request.permissionMode,
				sandboxMode: request.permissionMode === 'plan' ? 'read-only' : undefined,
				workspaceRoot,
				report: report.trim() || '主 AI 子代理没有返回内容。',
			};
		} catch (error) {
			const abortedByUser = request.signal.aborted && !timedOut;
			const message = error instanceof Error ? error.message : String(error);
			if (message === 'agent step limit exceeded' && report.trim()) {
				return {
					ok: true,
					exitCode: 0,
					timedOut: false,
					permissionMode: request.permissionMode,
					sandboxMode: request.permissionMode === 'plan' ? 'read-only' : undefined,
					workspaceRoot,
					report: `${report.trim()}\n\n[提示] 主 AI 子代理已达到 ${MAIN_AI_SUB_AGENT_MAX_STEPS} 步上限，以上为已生成的部分报告。`,
				};
			}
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

			return {
				ok: false,
				exitCode: timedOut ? 124 : abortedByUser ? 130 : 1,
				timedOut,
				permissionMode: request.permissionMode,
				sandboxMode: request.permissionMode === 'plan' ? 'read-only' : undefined,
				workspaceRoot,
				report: timedOut
					? `主 AI 子代理执行超时（${timeoutMs}ms）。`
					: abortedByUser
						? '主 AI 子代理已取消。'
						: `主 AI 子代理执行失败：${message}`,
			};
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
	return tool.category !== 'sub_agent';
}

function buildMainAiSubAgentMessages(request: SubAgentRunRequest): LLMMessage[] {
	return [
		{
			role: 'system',
			content: [
				'You are the main-ai sub-agent inside codeWiz.',
				'You may use the available non-sub-agent tools to gather evidence, but you must not keep exploring indefinitely.',
				`You have at most ${MAIN_AI_SUB_AGENT_MAX_STEPS} model steps. Use the early steps for only the highest-value checks, then stop calling tools and write the final report.`,
				'If evidence is incomplete, state the gap clearly instead of calling more tools.',
				'Return a concise final report for the parent agent. Do not include raw tool logs unless they are essential evidence.',
				'禁止使用表情包，中文回答',
			].join('\n'),
		},
		{
			role: 'user',
			content: buildSubAgentPrompt(request),
		},
	];
}

// 追加字符串，确保不超过最大字符数
function appendTruncated(current: string, next: string, maxChars: number): string {
	if (!next || current.length >= maxChars) {
		return current;
	}
	return current + next.slice(0, maxChars - current.length);
}
