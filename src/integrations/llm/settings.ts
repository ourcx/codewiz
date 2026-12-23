import {
	resolveExecutionPermissionMode,
	type ExecutionPermissionMode,
} from '../../shared/execution-permissions.js';
import {
	DEFAULT_AGENT_ROUTING,
	isTaskBackend,
	type AgentDefaults,
} from '../../shared/agent-routing.js';
import type { ModelCapabilities, ModelConfig } from '../../chat/config/modelConfig.js';
import {
	ModelProviderType,
	type ProviderConfig,
	type WireApiType,
} from '../../chat/config/providerConfig.js';
import {
	DEFAULT_TIMEOUT_MS,
	MAX_CONTEXT_CHARS,
	MAX_MESSAGE_CHARS,
	MAX_OUTPUT_CHARS,
	MAX_REPORT_CHARS,
} from '../constant.js';
import { type TelemetryLevel } from '../telemetry/types.js';

export type ProviderPresetId = 'anthropic' | 'openai' | 'google' | 'doubao' | 'ollama';

export type ChoiceOption<T extends string = string> = {
	value: T;
	label: string;
	description?: string;
};

export type ModelPreset = {
	value: string;
	label: string;
	description?: string;
	actualModelName?: string;
	capabilities?: ModelCapabilities;
};

export type ProviderPreset = {
	id: ProviderPresetId;
	label: string;
	description: string;
	providerType: ModelProviderType;
	// 协议由 provider 预设决定，当前不作为用户可编辑项暴露到设置页。
	defaultProtocol: WireApiType;
	supportedProtocols: ChoiceOption<WireApiType>[];
	// 默认请求地址；用户勾选 useCustomBaseUrl 后可覆盖成自定义地址。
	defaultBaseUrl: string;
	apiKeyLabel: string;
	apiKeyPlaceholder: string;
	baseUrlPlaceholder: string;
	websiteLabel?: string;
	websiteUrl?: string;
	defaultHeaders?: Record<string, string>;
	models: ModelPreset[];
};

/**
 * 设置相关
 */
export interface LLMSettings {
	agentDefaults?: AgentDefaults;
	providerId: ProviderPresetId;
	// 这里仍然保留 protocol，原因是最终构造 ProviderConfig 时需要它；
	// 但它来自 provider 预设，不是用户在设置页里手动切换的字段。
	protocol: WireApiType;
	model: string;
	apiKey: string;
	// 是否启用自定义请求地址。
	useCustomBaseUrl: boolean;
	// 自定义请求地址；未启用时回退到 provider 的 defaultBaseUrl。
	baseUrl: string;
	timeoutMs: number;
	enableFallback: boolean;
	// 终端配置
	terminalSettings: TerminalSettings;
	// codewiz 设置
	codewizSettings: CodeWizSettings;
}

/**
 * 整个 codewiz 的控制
 */
export interface CodeWizSettings {
	// 是否启用 codewiz 功能
	enable: boolean;
	// 是否启用可选的 Git/工作区 Checkpoint 回滚安全网（默认开启）
	enableCheckpoint?: boolean;
	// 埋点级别
	telemetryLevel: TelemetryLevel;
	// 子代理默认超时时间
	defaultTimeoutMs: number;
	// 子代理最大输出字符数
	maxOutputChars: number;
	// 子代理最大上下文字符数
	maxContextChars: number;
	// 子代理最大消息字符数
	maxMessageChars: number;
	// 子代理最大报告字符数
	maxReportChars: number;
}

/**
 * 终端配置
 */
export interface TerminalSettings {
	permissionMode?: ExecutionPermissionMode;
	allow: string[];
	deny: string[];
	// 是否把终端命令放入操作系统沙箱。启用后缺少可用后端时会拒绝执行。
	sandboxEnabled: boolean;
	// terminal_execute 的网络策略。deny 用于离线构建和本地检查。
	sandboxNetworkAccess: 'allow' | 'deny';
	// trae-cli 子代理的网络策略独立于终端命令；远程模型调用默认必须保留出站能力。
	subAgentNetworkAccess: 'allow' | 'deny';
	shellIntegrationTimeoutSeconds: number;
	subAgentTimeoutSeconds: number;
	outputLimitLines: number;
	customDenyCommand?: string;
}

/**
 * 允许的终端命令
 */
export const TERMINAL_ALLOW_OPTIONS = [
	{ value: 'pnpm', label: 'pnpm' },
	{ value: 'npm', label: 'npm' },
	{ value: 'yarn', label: 'yarn' },
	{ value: 'git', label: 'git' },
	{ value: 'node', label: 'node' },
	{ value: 'npx', label: 'npx' },
	{ value: 'tsc', label: 'tsc' },
	{ value: 'ls', label: 'ls' },
	{ value: 'pwd', label: 'pwd' },
	{ value: 'cat', label: 'cat' },
] as const;

/**
 * 不允许的终端命令
 */
export const TERMINAL_DENY_OPTIONS = [
	{ value: 'rm-root', label: '递归删除根目录' },
	{ value: 'fork-bomb', label: 'Fork bomb' },
	{ value: 'curl-pipe-shell', label: 'curl 管道执行 shell' },
	{ value: 'wget-pipe-shell', label: 'wget 管道执行 shell' },
	{ value: 'sudo', label: 'sudo 提权' },
	{ value: 'dev-redirection', label: '重定向到 /dev' },
	{ value: 'git-force-push', label: 'git 强制推送' },
	{ value: 'git-hard-reset', label: 'git hard reset' },
	{ value: 'git-clean', label: 'git clean' },
	{ value: 'git-history-rewrite', label: 'git 历史重写' },
	{ value: 'git-delete', label: 'git 删除分支或远端引用' },
] as const;

/**
 * 默认终端配置
 */
export const DEFAULT_TERMINAL_SETTINGS: TerminalSettings = {
	permissionMode: 'full-access',
	allow: [],
	deny: [],
	sandboxEnabled: false,
	sandboxNetworkAccess: 'allow',
	subAgentNetworkAccess: 'allow',
	shellIntegrationTimeoutSeconds: 60,
	subAgentTimeoutSeconds: 600,
	outputLimitLines: 500,
	customDenyCommand: '',
};

/**
 * 默认 codewiz 配置
 */
export const DEFAULT_CODEWIZ_SETTINGS: CodeWizSettings = {
	enable: false,
	enableCheckpoint: true,
	telemetryLevel: 'metrics',
	defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
	maxOutputChars: MAX_OUTPUT_CHARS,
	maxContextChars: MAX_CONTEXT_CHARS,
	maxMessageChars: MAX_MESSAGE_CHARS,
	maxReportChars: MAX_REPORT_CHARS,
};

export interface LLMConfigurationViewModel {
	settings: LLMSettings;
	providers: ProviderPreset[];
	provider: ProviderPreset;
	selectedModel?: ModelPreset;
	providerOptions: ChoiceOption<ProviderPresetId>[];
	protocolOptions: ChoiceOption<WireApiType>[];
	modelOptions: ChoiceOption[];
}
const DEFAULT_LLM_TIMEOUT_MS = 60_000;
const DEFAULT_PROVIDER_ID = 'google';
export const DEFAULT_PROVIDER_CONFIG_ID = 'codewiz-primary-provider';

// 这里集中维护设置页可选的 provider 预设。
// 作用：
// 1. 给前端设置页提供展示数据；
// 2. 给扩展侧生成 ProviderConfig / ModelConfig；
// 3. 保证最终调用 src/chat 时使用受控的 provider 与协议组合。
export const LLM_PROVIDER_PRESETS: ProviderPreset[] = [
	{
		id: 'anthropic',
		label: 'Anthropic',
		description: '使用 Anthropic Messages 协议，适合 Claude 系列模型。',
		providerType: ModelProviderType.ANTHROPIC,
		defaultProtocol: 'anthropic_messages',
		supportedProtocols: [
			{
				value: 'anthropic_messages',
				label: 'Anthropic Messages',
				description: 'Anthropic 官方协议。',
			},
		],
		defaultBaseUrl: 'https://api.anthropic.com/v1',
		apiKeyLabel: 'Anthropic API 密钥',
		apiKeyPlaceholder: 'sk-ant-...',
		baseUrlPlaceholder: 'https://api.anthropic.com/v1',
		websiteLabel: 'Anthropic Console',
		websiteUrl: 'https://console.anthropic.com/',
		defaultHeaders: {
			'anthropic-version': '2023-06-01',
		},
		models: [
			{
				value: 'claude-sonnet-4-5-20250929',
				label: 'Claude Sonnet 4.5',
				capabilities: {
					streaming: true,
					toolCalling: true,
					vision: true,
					maxContextTokens: 200_000,
				},
			},
			{
				value: 'claude-3-7-sonnet-latest',
				label: 'Claude 3.7 Sonnet',
				capabilities: {
					streaming: true,
					toolCalling: true,
					vision: true,
					maxContextTokens: 200_000,
				},
			},
			{
				value: 'claude-3-5-haiku-latest',
				label: 'Claude 3.5 Haiku',
				capabilities: {
					streaming: true,
					toolCalling: true,
					vision: true,
					maxContextTokens: 200_000,
				},
			},
		],
	},
	{
		id: 'openai',
		label: 'OpenAI',
		description: '使用 OpenAI Chat Completions 协议，适合 GPT / o 系列模型。',
		providerType: ModelProviderType.OPENAI,
		defaultProtocol: 'openai_chat_completions',
		supportedProtocols: [
			{
				value: 'openai_chat_completions',
				label: 'OpenAI Chat Completions',
				description: 'OpenAI 兼容协议。',
			},
		],
		defaultBaseUrl: 'https://api.openai.com/v1',
		apiKeyLabel: 'OpenAI API 密钥',
		apiKeyPlaceholder: 'sk-...',
		baseUrlPlaceholder: 'https://api.openai.com/v1',
		websiteLabel: 'OpenAI Platform',
		websiteUrl: 'https://platform.openai.com/api-keys',
		models: [
			{
				value: 'gpt-4.1',
				label: 'GPT-4.1',
				capabilities: { streaming: true, toolCalling: true, vision: true, jsonMode: true },
			},
			{
				value: 'gpt-4.1-mini',
				label: 'GPT-4.1 Mini',
				capabilities: { streaming: true, toolCalling: true, vision: true, jsonMode: true },
			},
			{
				value: 'o4-mini',
				label: 'o4-mini',
				capabilities: { streaming: true, toolCalling: true },
			},
		],
	},
	{
		id: 'google',
		label: 'Google',
		description: '使用 Gemini Generate Content 协议，适合 Gemini 系列模型。',
		providerType: ModelProviderType.GOOGLE,
		defaultProtocol: 'gemini_generate_content',
		supportedProtocols: [
			{
				value: 'gemini_generate_content',
				label: 'Gemini Generate Content',
				description: 'Gemini 官方协议。',
			},
		],
		defaultBaseUrl: 'https://generativelanguage.googleapis.com',
		apiKeyLabel: 'Google AI API 密钥',
		apiKeyPlaceholder: 'AIza...',
		baseUrlPlaceholder: 'https://generativelanguage.googleapis.com',
		websiteLabel: 'Google AI Studio',
		websiteUrl: 'https://aistudio.google.com/app/apikey',
		models: [
			{
				value: 'gemini-2.5-pro',
				label: 'Gemini 2.5 Pro',
				capabilities: { streaming: true, toolCalling: true, vision: true, jsonMode: true },
			},
			{
				value: 'gemini-2.5-flash',
				label: 'Gemini 2.5 Flash',
				capabilities: { streaming: true, toolCalling: true, vision: true, jsonMode: true },
			},
		],
	},
	{
		id: 'doubao',
		label: 'Doubao',
		description: '走火山引擎 Ark 的 OpenAI 兼容协议，适合豆包模型。',
		providerType: ModelProviderType.DOUBAO,
		defaultProtocol: 'openai_chat_completions',
		supportedProtocols: [
			{
				value: 'openai_chat_completions',
				label: 'OpenAI Compatible',
				description: 'Ark OpenAI 兼容端点。',
			},
		],
		defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
		apiKeyLabel: 'Ark API 密钥',
		apiKeyPlaceholder: '请填写火山引擎 Ark API Key',
		baseUrlPlaceholder: 'https://ark.cn-beijing.volces.com/api/v3',
		websiteLabel: '火山引擎 Ark',
		websiteUrl: 'https://console.volcengine.com/ark',
		models: [
			{
				value: 'doubao-1.5-pro',
				label: 'Doubao 1.5 Pro',
				capabilities: { streaming: true, toolCalling: true, vision: true },
			},
			{
				value: 'doubao-1.5-thinking',
				label: 'Doubao 1.5 Thinking',
				capabilities: { streaming: true, toolCalling: true },
			},
			{
				value: 'doubao-seed-code-preview',
				label: 'Doubao Seed Code Preview',
				capabilities: { streaming: true, toolCalling: true },
			},
		],
	},
	{
		id: 'ollama',
		label: 'Ollama',
		description: '使用本地 Ollama 的 OpenAI 兼容端点，适合离线或内网场景。',
		providerType: ModelProviderType.OLLAMA,
		defaultProtocol: 'openai_chat_completions',
		supportedProtocols: [
			{
				value: 'openai_chat_completions',
				label: 'OpenAI Compatible',
				description: 'Ollama /v1 兼容端点。',
			},
		],
		defaultBaseUrl: 'http://127.0.0.1:11434/v1',
		apiKeyLabel: 'API 密钥',
		apiKeyPlaceholder: '本地 Ollama 可留空',
		baseUrlPlaceholder: 'http://127.0.0.1:11434/v1',
		models: [
			{
				value: 'qwen2.5-coder:latest',
				label: 'Qwen2.5 Coder',
				capabilities: { streaming: true, toolCalling: true },
			},
			{
				value: 'deepseek-r1:latest',
				label: 'DeepSeek R1',
				capabilities: { streaming: true, toolCalling: false },
			},
			{
				value: 'llama3.1:latest',
				label: 'Llama 3.1',
				capabilities: { streaming: true, toolCalling: false, vision: false },
			},
		],
	},
];

export const DEFAULT_LLM_SETTINGS: LLMSettings = {
	providerId: DEFAULT_PROVIDER_ID,
	protocol: getProviderPreset(DEFAULT_PROVIDER_ID).defaultProtocol,
	model: getProviderPreset(DEFAULT_PROVIDER_ID).models[0]?.value ?? '',
	apiKey: '',
	useCustomBaseUrl: false,
	baseUrl: getProviderPreset(DEFAULT_PROVIDER_ID).defaultBaseUrl,
	timeoutMs: DEFAULT_LLM_TIMEOUT_MS,
	enableFallback: false,
	terminalSettings: DEFAULT_TERMINAL_SETTINGS,
	codewizSettings: DEFAULT_CODEWIZ_SETTINGS,
};

// 根据 providerId 取预设；兜底返回第一个，避免配置损坏时页面直接报错。
export function getProviderPreset(providerId: ProviderPresetId): ProviderPreset {
	return LLM_PROVIDER_PRESETS.find((preset) => preset.id === providerId) ?? LLM_PROVIDER_PRESETS[0];
}

// 根据当前 provider + model 取模型预设，供设置页展示和构建 ModelConfig 时复用。
export function getModelPreset(
	settings: Pick<LLMSettings, 'providerId' | 'model'>,
): ModelPreset | undefined {
	return getProviderPreset(settings.providerId).models.find(
		(model) => model.value === settings.model,
	);
}

// 统一做设置归一化：
// 1. 把缺省值补齐；
// 2. 把协议收敛为 provider 允许的默认协议；
// 3. 把模型和请求地址修正成当前 provider 下的有效值。
export function normalizeLLMSettings(input: Partial<LLMSettings> = {}): LLMSettings {
	const provider = getProviderPreset(input.providerId ?? DEFAULT_LLM_SETTINGS.providerId);
	// 协议始终跟随 provider 预设做兼容性校验，不接受任意自定义。
	const protocol = provider.supportedProtocols.some((item) => item.value === input.protocol)
		? (input.protocol ?? provider.defaultProtocol)
		: provider.defaultProtocol;
	const rawModel = input.model?.trim() ?? '';
	const selectedModel = provider.models.find((item) => item.value === rawModel);
	// 模型优先使用用户明确输入的值：
	// - 如果命中了 provider 预设，就继续走预设模型
	// - 如果是非预设值，也保留它，便于对接兼容网关上的自定义模型名
	// - 只有完全没填时才回退到 provider 默认模型
	const model = rawModel || provider.models[0]?.value || '';
	const useCustomBaseUrl = input.useCustomBaseUrl ?? DEFAULT_LLM_SETTINGS.useCustomBaseUrl;
	// 允许用户自定义请求地址，但空值时仍然退回 provider 默认地址，避免保存出无效配置。
	const baseUrl = useCustomBaseUrl
		? input.baseUrl?.trim() || provider.defaultBaseUrl
		: provider.defaultBaseUrl;
	const terminalSettings = input.terminalSettings ?? DEFAULT_TERMINAL_SETTINGS;
	const permissionMode = resolveExecutionPermissionMode(terminalSettings.permissionMode);

	return {
		agentDefaults: {
			assistant:
				isTaskBackend(input.agentDefaults?.assistant) ||
				input.agentDefaults?.assistant === 'configured'
					? input.agentDefaults.assistant
					: DEFAULT_AGENT_ROUTING.assistant,
			execution:
				isTaskBackend(input.agentDefaults?.execution) || input.agentDefaults?.execution === 'self'
					? input.agentDefaults.execution
					: DEFAULT_AGENT_ROUTING.execution,
			models: input.agentDefaults?.models ?? {},
		},
		providerId: provider.id,
		protocol,
		model: selectedModel?.value ?? model,
		apiKey: input.apiKey ?? '',
		useCustomBaseUrl,
		baseUrl,
		timeoutMs: input.timeoutMs && input.timeoutMs > 0 ? input.timeoutMs : DEFAULT_LLM_TIMEOUT_MS,
		enableFallback: input.enableFallback ?? DEFAULT_LLM_SETTINGS.enableFallback,
		terminalSettings: {
			allow: [...(terminalSettings.allow ?? [])],
			deny: [...(terminalSettings.deny ?? [])],
			permissionMode,
			// 默认关闭 OS 沙箱；仅在非 full-access 模式且显式开启时启用。
			sandboxEnabled:
				permissionMode === 'full-access' ? false : Boolean(terminalSettings.sandboxEnabled),
			sandboxNetworkAccess: terminalSettings.sandboxNetworkAccess === 'deny' ? 'deny' : 'allow',
			subAgentNetworkAccess: terminalSettings.subAgentNetworkAccess === 'deny' ? 'deny' : 'allow',
			shellIntegrationTimeoutSeconds:
				terminalSettings.shellIntegrationTimeoutSeconds > 0
					? terminalSettings.shellIntegrationTimeoutSeconds
					: DEFAULT_TERMINAL_SETTINGS.shellIntegrationTimeoutSeconds,
			subAgentTimeoutSeconds:
				terminalSettings.subAgentTimeoutSeconds > 0
					? terminalSettings.subAgentTimeoutSeconds
					: DEFAULT_TERMINAL_SETTINGS.subAgentTimeoutSeconds,
			outputLimitLines:
				terminalSettings.outputLimitLines > 0
					? terminalSettings.outputLimitLines
					: DEFAULT_TERMINAL_SETTINGS.outputLimitLines,
			customDenyCommand: terminalSettings.customDenyCommand?.trim() ?? '',
		},
		codewizSettings: {
			...DEFAULT_CODEWIZ_SETTINGS,
			...(input.codewizSettings ?? {}),
			enableCheckpoint:
				input.codewizSettings?.enableCheckpoint ?? DEFAULT_CODEWIZ_SETTINGS.enableCheckpoint,
			defaultTimeoutMs: normalizeInteger(
				input.codewizSettings?.defaultTimeoutMs,
				DEFAULT_CODEWIZ_SETTINGS.defaultTimeoutMs,
				30_000,
				3_600_000,
			),
			maxOutputChars: normalizeInteger(
				input.codewizSettings?.maxOutputChars,
				DEFAULT_CODEWIZ_SETTINGS.maxOutputChars,
				1,
				MAX_OUTPUT_CHARS,
			),
			maxContextChars: normalizeInteger(
				input.codewizSettings?.maxContextChars,
				DEFAULT_CODEWIZ_SETTINGS.maxContextChars,
				1,
				MAX_CONTEXT_CHARS,
			),
			maxMessageChars: normalizeInteger(
				input.codewizSettings?.maxMessageChars,
				DEFAULT_CODEWIZ_SETTINGS.maxMessageChars,
				1,
				MAX_MESSAGE_CHARS,
			),
			maxReportChars: normalizeInteger(
				input.codewizSettings?.maxReportChars,
				DEFAULT_CODEWIZ_SETTINGS.maxReportChars,
				1,
				MAX_REPORT_CHARS,
			),
		},
	};
}

function normalizeInteger(
	value: number | undefined,
	fallback: number,
	min: number,
	max: number,
): number {
	if (!Number.isFinite(value)) {
		return fallback;
	}
	return Math.min(max, Math.max(min, Math.trunc(value as number)));
}

export function buildLLMConfigurationViewModel(
	input: Partial<LLMSettings> = {},
): LLMConfigurationViewModel {
	const settings = normalizeLLMSettings(input);
	const provider = getProviderPreset(settings.providerId);
	const selectedModel = getModelPreset(settings);
	const modelOptions = provider.models.map((item) => ({
		value: item.value,
		label: item.label,
		description: item.description,
	}));

	// 如果当前保存的是自定义模型，把它也拼回 options，避免首页下拉无法展示当前值。
	if (settings.model && !selectedModel) {
		modelOptions.unshift({
			value: settings.model,
			label: `自定义: ${settings.model}`,
			description: '当前使用的是手动输入的模型 ID。',
		});
	}

	return {
		settings,
		providers: LLM_PROVIDER_PRESETS,
		provider,
		selectedModel,
		providerOptions: LLM_PROVIDER_PRESETS.map((item) => ({
			value: item.id,
			label: item.label,
			description: item.description,
		})),
		protocolOptions: provider.supportedProtocols,
		modelOptions,
	};
}

// 统一解析最终请求地址，调用 src/chat 之前只看这里的结果。
export function resolveProviderBaseUrl(settings: LLMSettings): string {
	const provider = getProviderPreset(settings.providerId);
	// 扩展最终发请求时只看这里解析出来的地址。
	return settings.useCustomBaseUrl
		? settings.baseUrl.trim() || provider.defaultBaseUrl
		: provider.defaultBaseUrl;
}

// 把设置页里的用户配置转换成 src/chat 需要的 ProviderConfig。
export function buildProviderConfig(
	input: Partial<LLMSettings> = {},
	providerConfigId = DEFAULT_PROVIDER_CONFIG_ID,
): ProviderConfig {
	const settings = normalizeLLMSettings(input);
	const provider = getProviderPreset(settings.providerId);

	return {
		id: providerConfigId,
		type: provider.providerType,
		displayName: provider.label,
		// 这里会把默认地址或用户配置的自定义地址，统一收敛成最终请求地址。
		baseUrl: resolveProviderBaseUrl(settings),
		apiKey: settings.apiKey.trim() || undefined,
		defaultHeaders: provider.defaultHeaders,
		timeoutMs: settings.timeoutMs,
		wireApi: settings.protocol,
	};
}

// 把设置页里的模型选择转换成 src/chat 需要的 ModelConfig。
export function buildModelConfig(
	input: Partial<LLMSettings> = {},
	providerConfigId = DEFAULT_PROVIDER_CONFIG_ID,
): ModelConfig {
	const settings = normalizeLLMSettings(input);
	const model = getModelPreset(settings);

	return {
		model: settings.model,
		providerId: providerConfigId,
		actualModelName: model?.actualModelName,
		capabilities: model?.capabilities,
	};
}

// 用于界面展示当前模型名，优先展示更友好的 label。
export function getCurrentModelLabel(input: Partial<LLMSettings> = {}): string {
	const viewModel = buildLLMConfigurationViewModel(input);
	return viewModel.selectedModel?.label ?? viewModel.settings.model;
}
