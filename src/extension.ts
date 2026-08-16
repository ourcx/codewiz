import * as vscode from 'vscode';
import * as crypto from 'node:crypto';

import {
	buildLLMConfigurationViewModel,
	DEFAULT_CODEWIZ_SETTINGS,
	DEFAULT_TERMINAL_SETTINGS,
	normalizeLLMSettings,
	type CodeWizSettings,
	type LLMSettings,
} from './integrations/llm/settings.js';
import { createLLMClient } from './integrations/llm/index.js';
import { PRODUCT_INFORMATION } from './integrations/prompt/PRODUCT_INFORMATION.js';
import {
	makeBuiltinEchoTool,
	makeSubAgentTool,
	makeTerminalTool,
	MainAiSubAgentProvider,
	runAgent,
	TraeCliSubAgentProvider,
	ToolRegistry,
} from './agent/index.js';
import type { AgentTool, SubAgentSharedContext } from './agent/index.js';
import type { LLMMessage } from './chat/basics/message.js';
import type {
	ChatMessageState,
	ExtensionToWebviewMessage,
	SidebarContextMessage,
	ToolApprovalRequestState,
	ToolExecutionState,
	ToolResultView,
	WebviewPage,
	WebviewState,
	WebviewToExtensionMessage,
} from './shared/webview';
import { TONE_AND_FORMATTING } from './integrations/prompt/TONE_AND_FORMATTING.js';
import { FluxHookReporter } from './integrations/flux/hooks.js';
import { initTelemetry, log, telemetry, textMeta } from './integrations/telemetry/index.js';
import { LLMError } from './chat/index.js';

/** 普通 LLM 配置序列化到 globalState，便于扩展重启后恢复。 */
const LLM_SETTINGS_STORAGE_KEY = 'codeWiz.llmSettings';
/** 终端配置序列化到 globalState，便于扩展重启后恢复。 */
const TERMINAL_SETTINGS_STORAGE_KEY = 'codeWiz.terminalSettings';
/** API Key 单独放到 VS Code secrets，避免和普通配置一起明文持久化。 */
const LLM_API_KEY_SECRET_KEY = 'codeWiz.llmApiKey';
/** codewiz 的基本设置 */
const CODEWIZ_SETTINGS_STORAGE_KEY = 'codeWiz.settings';

type StoredLLMSettings = Omit<LLMSettings, 'apiKey'>;

// 这个 Provider 负责管理侧边栏 Webview 的整个生命周期，
// 同时把扩展侧拿到的编辑器内容转发给前端 React 页面。
//
// 原理：
// VS Code 扩展和 Webview 运行在两个隔离环境里：
// 1. 扩展侧运行在 Extension Host，能访问 VS Code API、globalState、secrets
// 2. Webview 侧运行在浏览器沙箱里，只能通过 postMessage 和扩展通信
//
// 所以这里把 Provider 设计成“状态中枢”：
// - 扩展侧负责读取 VS Code 能力和本地持久化数据
// - Webview 只接收已经组装好的状态并负责渲染
// - 所有用户操作再通过消息发回扩展侧处理
//
// 这样做的好处是：
// - 前端页面不需要知道 VS Code 存储细节
// - 配置读取、保存、页面切换都只有一个可信入口
// - 后面要加埋点、日志、权限控制时可以集中在扩展侧做
class CodeWizSidebarProvider implements vscode.WebviewViewProvider {
	public static readonly viewType = 'codeWiz.sidebar';
	private view?: vscode.WebviewView;
	private readonly statusBarItem: vscode.StatusBarItem;
	// 缓存最近一次上下文消息，这样页面切换或重新渲染后仍能恢复展示。
	private latestContextMessage: SidebarContextMessage | null = null;
	// 扩展侧维护当前页面路由，webview 刷新后可以重新恢复到正确页面。
	private activePage: WebviewPage = 'home';
	// 聊天记录和生成状态也放在扩展侧，避免 webview 刷新后丢失当前会话。
	private chatMessages: ChatMessageState[] = [];
	private isStreaming = false;
	private activeChatAbortController?: AbortController;
	// ToolRegistry 存放 agent 可调用的内部工具；LLM 只能看到 schema，handler 只在扩展侧执行。
	private readonly toolRegistry = new ToolRegistry();
	// 工具执行历史用于渲染独立工具面板，和聊天气泡分离，方便后续扩展 terminal/rag/mcp 的不同展示。
	private toolExecutions: ToolExecutionState[] = [];
	// 待审批列表只表示“当前需要用户处理”的请求，用户允许/拒绝后会从这里移除。
	private pendingToolApprovals: ToolApprovalRequestState[] = [];
	// 审批是异步 UI 行为：agent loop 需要暂停等待用户点击。
	// 这里用 requestId -> resolver 保存 Promise 的继续执行入口。
	private readonly toolApprovalResolvers = new Map<string, (approved: boolean) => void>();
	private readonly fluxOutput: vscode.OutputChannel;
	private readonly fluxHooks: FluxHookReporter;

	public constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly extensionContext: vscode.ExtensionContext,
	) {
		this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
		this.statusBarItem.command = 'codeWiz.openSidebar';
		this.statusBarItem.show();
		this.extensionContext.subscriptions.push(this.statusBarItem);
		this.setStatus('ready');
		this.fluxOutput = vscode.window.createOutputChannel('CodeWiz Flux');
		this.extensionContext.subscriptions.push(this.fluxOutput);
		this.fluxHooks = new FluxHookReporter(
			() => this.getWorkspaceCwd(),
			undefined,
			(message) => {
				this.fluxOutput.appendLine(`[${new Date().toISOString()}] ${message}`);
			},
		);
		// 先注册一个最小 builtin 工具，用于验证 agent loop 和 tool_call 回填链路。
		// 再注册 sub_agent / terminal 工具，让模型可以按任务类型选择委托或执行命令。
		this.toolRegistry.register(makeBuiltinEchoTool());
		// 注册 trae-cli 子代理工具
		this.toolRegistry.register(
			makeSubAgentTool(
				'sub_agent_planner_trae',
				'trae-cli组成的 sub-agent，但是由于是公司的，需要排队，会比较慢，默认使用模型是 gpt-5.6 sol，推荐当做计划工具使用',
				new TraeCliSubAgentProvider(
					() => this.getSubAgentTimeoutMs(),
					() => this.getSettings().then((settings) => settings.codewizSettings),
				),
				() => this.buildSubAgentSharedContext(),
			),
		);
		// 注册 主 ai 的子代理工具
		this.toolRegistry.register(
			makeSubAgentTool(
				'sub_agent_worker_main',
				'主ai组成的 sub-agent，默认使用模型是和主ai相同的模型，推荐当做工作工具使用',
				new MainAiSubAgentProvider(
					() => this.getSubAgentTimeoutMs(),
					() => this.toolRegistry,
					() => this.getSettings(),
				),
				() => this.buildSubAgentSharedContext(),
			),
		);
		// 终端工具
		this.toolRegistry.register(
			makeTerminalTool(() => this.getSettings().then((settings) => settings.terminalSettings)),
		);
		//// TODO 这里有一个控制整个agent的工具，很多基础配置要从这里拿到
		// this.toolRegistry.register(
		// 	makeCodeWizTool(() => this.getSettings().then((settings) => settings.codewizSettings.codewizToolSettings)),
		// );
	}

	public resolveWebviewView(webviewView: vscode.WebviewView) {
		// VS Code 在侧边栏真正显示时才会调用这里；
		// 这里完成 webview 初始化、消息绑定和 HTML 注入。
		//
		// 原理：
		// Webview 每次创建时，前端 React 都像“新开了一个页面”，不会天然记住扩展侧之前的状态。
		// 所以这里一旦拿到 webview 实例，就要立即：
		// 1. 配置脚本和资源访问权限
		// 2. 绑定消息监听，建立双向通信
		// 3. 注入宿主 HTML，让前端 bundle 挂载起来
		// 4. 主动 postState，把当前完整状态推给前端
		this.view = webviewView;
		const webview = webviewView.webview;

		webview.options = {
			enableScripts: true,
			// 只允许 Webview 读取扩展 dist 目录下的资源，避免随意访问本地文件。
			localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist')],
		};

		webview.onDidReceiveMessage((message: WebviewToExtensionMessage) => {
			void this.handleWebviewMessage(message);
		});
		webview.html = this.getHtml(webview);
		// Webview 真正挂载后，主动下发一次完整状态，避免前端需要自己拼初始数据。
		void this.postState();
	}

	public postMessage(message: SidebarContextMessage) {
		this.latestContextMessage = message;
		// 扩展侧收到新的编辑器上下文后，直接刷新整个 webview 状态。
		//
		// 原理：
		// 不直接把“单条上下文消息”裸发给前端，而是触发一次整状态刷新，
		// 这样前端永远只依赖一份完整 state，避免“上下文更新了但配置还是旧的”这种局部不一致。
		void this.postState();
	}

	public dispose() {
		this.fluxHooks.endSession();
	}

	private setStatus(status: 'ready' | 'generating' | 'approval' | 'error', detail?: string) {
		const statusView = {
			ready: { text: '$(sparkle) codeWiz', tooltip: 'codeWiz 就绪' },
			generating: { text: '$(loading~spin) codeWiz', tooltip: 'codeWiz 正在生成回复' },
			approval: { text: '$(shield) codeWiz', tooltip: 'codeWiz 等待工具审批' },
			error: { text: '$(error) codeWiz', tooltip: 'codeWiz 最近一次请求失败' },
		}[status];
		this.statusBarItem.text = statusView.text;
		this.statusBarItem.tooltip = detail ? `${statusView.tooltip}\n${detail}` : statusView.tooltip;
		this.statusBarItem.backgroundColor =
			status === 'error'
				? new vscode.ThemeColor('statusBarItem.errorBackground')
				: status === 'approval'
					? new vscode.ThemeColor('statusBarItem.warningBackground')
					: undefined;
	}

	private async notifyApprovalRequired() {
		const action = await vscode.window.showWarningMessage(
			'codeWiz 正在等待工具审批。',
			'打开 codeWiz',
		);
		if (action === '打开 codeWiz') {
			await vscode.commands.executeCommand('codeWiz.openSidebar');
		}
	}

	private async handleWebviewMessage(message: WebviewToExtensionMessage) {
		try {
			if (message.type !== 'telemetry/event') {
				telemetry.track('ui.action', { type: message.type });
			}
			// Webview 的所有用户动作都收口到这里：
			// 1. ready/request 用于拉取最新状态；
			// 2. navigation/change 切页；
			// 3. settings/save 负责持久化配置。
			//
			// 原理：
			// Webview 不能直接改扩展内存，也不能直接碰 VS Code 的 secrets/globalState。
			// 所以页面上的任何交互，最终都要转成消息，回到扩展侧执行。
			// 这里相当于一个很轻量的“消息路由器”。
			switch (message.type) {
				case 'webview/ready':
				case 'settings/request':
					await this.postState();
					return;
				case 'navigation/change':
					this.activePage = message.page;
					await this.postState();
					return;
				case 'settings/save':
					await this.saveSettings(message.settings);
					await this.postState();
					return;
				case 'chat/send':
					await this.sendMessage(message);
					return;
				case 'chat/stop':
					await this.stopMessage();
					return;
				case 'tool/approval-response':
					await this.handleToolApprovalResponse(message.requestId, message.approved);
					return;
				case 'telemetry/event':
					telemetry.track(`webview.${message.name}`, message.props);
					return;
				default:
					return;
			}
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : '设置保存失败，请稍后重试。';
			void vscode.window.showErrorMessage(errorMessage);
			await this.postWebviewMessage({
				type: 'webview/error',
				message: errorMessage,
			});
		}
	}

	private async postState() {
		// 统一由扩展侧组装页面状态，前端只负责展示，避免状态来源分散。
		//
		// 原理：
		// 与其让前端分别请求“当前页面”“当前上下文”“当前模型配置”，
		// 不如让扩展侧一次性生成完整快照并下发。
		// 这样前端拿到的 state 在同一个时间点上是自洽的，更接近服务端渲染里“单次响应一份完整视图模型”的思路。
		const state = await this.buildState();
		await this.postWebviewMessage({
			type: 'webview/state',
			state,
		});
	}

	private async buildState(): Promise<WebviewState> {
		// Webview 需要的状态由扩展侧一次性组装好，
		// 这样 React 页面可以保持“只消费状态”的简单模型。
		//
		// 原理：
		// 这里返回的不是底层存储格式，而是前端可直接消费的 ViewModel。
		// 比如 LLM 配置会被 buildLLMConfigurationViewModel 转成带有 provider 列表、默认值、说明文案的结构，
		// 页面不需要自己推导“这个 provider 对应哪些模型、默认地址是什么”。
		const settings = await this.getSettings();
		return {
			activePage: this.activePage,
			contextMessage: this.latestContextMessage,
			chat: {
				messages: this.chatMessages,
				isStreaming: this.isStreaming,
			},
			tools: {
				// 工具面板状态也放在完整 WebviewState 里，页面每次只消费一份统一快照。
				pendingApprovals: this.pendingToolApprovals,
				executions: this.toolExecutions,
			},
			llm: buildLLMConfigurationViewModel(settings),
		};
	}

	private async getSettings(): Promise<LLMSettings> {
		// 普通配置放 globalState，敏感信息 apiKey 放 secrets。
		// 读取后统一走 normalize，确保前端拿到的始终是完整、可用的一份配置。
		//
		// 原理：
		// 1. globalState 适合放 providerId/model/baseUrl 这类普通设置
		// 2. secrets 适合放 apiKey 这种敏感信息，VS Code 会走专门的安全存储
		// 3. normalize 的作用是“补默认值 + 修正非法组合”
		//
		// 举例：
		// - 用户切到新的 provider，但本地残留了旧 model
		// - 用户关闭自定义地址，却还保留了旧的 baseUrl
		// 这些情况都会在 normalize 阶段被整理成一份稳定配置。
		const stored = this.extensionContext.globalState.get<Partial<StoredLLMSettings>>(
			LLM_SETTINGS_STORAGE_KEY,
			{},
		);
		const terminalSettings = this.extensionContext.globalState.get(
			TERMINAL_SETTINGS_STORAGE_KEY,
			DEFAULT_TERMINAL_SETTINGS,
		);

		// codewiz 设置
		const codewizSettings = this.extensionContext.globalState.get(
			CODEWIZ_SETTINGS_STORAGE_KEY,
			DEFAULT_CODEWIZ_SETTINGS,
		);
		const apiKey = (await this.extensionContext.secrets.get(LLM_API_KEY_SECRET_KEY)) ?? '';
		return normalizeLLMSettings({
			...stored,
			apiKey,
			terminalSettings,
			codewizSettings,
		});
	}

	private async saveSettings(settings: LLMSettings): Promise<void> {
		// 保存前先归一化，确保写入的是一份可直接拿来发请求的稳定配置。
		// 同时把 apiKey 和普通设置拆开保存，降低敏感信息暴露面。
		//
		// 原理：
		// 页面里编辑的是“草稿态”表单数据，用户可能输入到一半，字段组合也可能暂时不完整。
		// 保存时再次 normalize，能保证真正落盘的是一份规则化后的配置。
		//
		// 保存拆分逻辑：
		// - rest 写入 globalState，负责恢复用户偏好
		// - apiKey 写入 secrets，负责安全保管敏感字段
		const normalized = normalizeLLMSettings(settings);
		const { apiKey, terminalSettings, codewizSettings, ...rest } = normalized;

		// llm 配置写入 globalState
		await this.extensionContext.globalState.update(LLM_SETTINGS_STORAGE_KEY, rest);

		// 终端配置写入 globalState
		await this.extensionContext.globalState.update(TERMINAL_SETTINGS_STORAGE_KEY, terminalSettings);
		await this.extensionContext.globalState.update(CODEWIZ_SETTINGS_STORAGE_KEY, codewizSettings);

		if (apiKey.trim()) {
			await this.extensionContext.secrets.store(LLM_API_KEY_SECRET_KEY, apiKey.trim());
		} else {
			await this.extensionContext.secrets.delete(LLM_API_KEY_SECRET_KEY);
		}

		void vscode.window.showInformationMessage(
			`已切换到 ${buildLLMConfigurationViewModel(normalized).provider.label} / ${normalized.model}`,
		);
		// 日志埋点
		telemetry.track('settings.save', {
			providerId: normalized.providerId,
			model: normalized.model,
			useCustomBaseUrl: normalized.useCustomBaseUrl,
			telemetryLevel: normalized.codewizSettings.telemetryLevel,
		});
	}

	private async postWebviewMessage(message: ExtensionToWebviewMessage) {
		if (!this.view) {
			return;
		}
		// 所有发给页面的消息都统一走这里，便于后续集中扩展埋点或日志。
		//
		// 原理：
		// Webview 通信本质上是“异步消息传递”，不是函数调用。
		// 把出口收口后，后续如果要加：
		// - 消息日志
		// - 调试开关
		// - 统一错误包装
		// 就不需要去全文件搜 postMessage。
		await this.view.webview.postMessage(message);
	}

	/**
	 * 发送用户消息到 LLM 模型
	 * @param message 用户消息
	 * @returns
	 */
	private async sendMessage(message: Extract<WebviewToExtensionMessage, { type: 'chat/send' }>) {
		// sendMessage 是“页面发起对话”的真正入口：
		// 1. 先把用户消息和一个空的 assistant 占位消息塞进状态；
		// 2. 再调用 src/chat 的 streamChat；
		// 3. 收到 text_delta 后持续覆盖 assistant 占位消息内容。
		const prompt = message.message.trim();
		//// TODO 这里是后面要修改的
		if (!prompt) {
			return;
		}

		//埋点上下文
		const chatId = crypto.randomUUID();
		const chatStartedAt = Date.now();
		let firstTokenAt = 0;
		const toolStartedAt = new Map<string, number>();

		if (this.isStreaming) {
			await this.postWebviewMessage({
				type: 'webview/error',
				message: '当前正在生成回复，请先等待完成或点击停止。',
			});
			return;
		}
		const savedSettings = await this.getSettings();
		const settings = normalizeLLMSettings({
			...savedSettings,
			model: message.model || savedSettings.model,
		});

		if (!settings.model) {
			await this.postWebviewMessage({
				type: 'webview/error',
				message: '请先在设置页选择一个可用模型。',
			});
			return;
		}
		telemetry.track(
			'chat.send',
			{
				model: settings.model,
				providerId: settings.providerId,
				...textMeta(prompt), // 只落 chars + sha8，不落正文
				historyCount: this.chatMessages.length,
				hasContext: Boolean(this.latestContextMessage),
			},
			{ chatId },
		);

		this.fluxHooks.startSession();
		this.fluxHooks.prompt(prompt);

		const userMessageId = crypto.randomUUID();
		const assistantMessageId = crypto.randomUUID();
		let currentAssistantMessageId = assistantMessageId;
		let shouldStartNewAssistantMessage = false;

		this.chatMessages = [
			...this.chatMessages,
			{
				id: userMessageId,
				role: 'user',
				content: prompt,
				createdAt: Date.now(),
				status: 'done',
				model: settings.model,
			},
			{
				id: assistantMessageId,
				role: 'assistant',
				content: '',
				createdAt: Date.now() + 1,
				status: 'streaming',
				model: settings.model,
			},
		];
		this.isStreaming = true;
		await this.postState();

		/**
		 * 确保有 assistant 消息在当前对话中
		 * @returns 当前 assistant 消息的 id
		 */
		const ensureAssistantMessage = () => {
			const current = this.chatMessages.find((item) => item.id === currentAssistantMessageId);
			if (current && !shouldStartNewAssistantMessage) {
				return currentAssistantMessageId;
			}

			currentAssistantMessageId = crypto.randomUUID();
			shouldStartNewAssistantMessage = false;
			this.chatMessages = [
				...this.chatMessages,
				{
					id: currentAssistantMessageId,
					role: 'assistant',
					content: '',
					createdAt: Date.now(),
					status: 'streaming',
					model: settings.model,
				},
			];
			return currentAssistantMessageId;
		};

		/**
		 * 关闭当前 assistant 消息段落
		 */
		const closeCurrentAssistantSegment = () => {
			const current = this.chatMessages.find((item) => item.id === currentAssistantMessageId);
			if (!current || current.role !== 'assistant') {
				shouldStartNewAssistantMessage = true;
				return;
			}
			if (!current.content.trim()) {
				this.chatMessages = this.chatMessages.filter(
					(item) => item.id !== currentAssistantMessageId,
				);
			} else if (current.status === 'streaming') {
				this.updateChatMessage(currentAssistantMessageId, (message) => ({
					...message,
					status: 'done',
				}));
			}
			shouldStartNewAssistantMessage = true;
		};

		const abortController = new AbortController();
		this.activeChatAbortController = abortController;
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

		try {
			// 这里不再直接调用 streamChat，而是走 AgentToolLayer：
			// runAgent 会把 tools 暴露给 LLM，并在收到 tool_call 后执行 handler 再回填结果。
			const result = await runAgent(client, this.toolRegistry, {
				model: settings.model,
				messages: this.buildChatRequestMessages(),
				signal: abortController.signal,
				metadata: {
					source: 'codeWiz.sidebar',
					chatId,
					sharedContext: this.buildSubAgentSharedContext(),
				},
				onUsage: (usage, step) => {
					telemetry.track(
						'llm.usage',
						{
							inputTokens: usage.inputTokens,
							outputTokens: usage.outputTokens,
							step,
						},
						{ chatId },
					);
				},
				onTextDelta: async (delta) => {
					const targetAssistantMessageId = ensureAssistantMessage();
					if (!firstTokenAt) {
						firstTokenAt = Date.now();
						telemetry.track(
							'llm.first_token',
							{ latencyMs: firstTokenAt - chatStartedAt },
							{ chatId },
						);
					}
					// 每拿到一个增量 token，就把 assistant 消息内容向后追加，再把完整 state 推回 webview。
					this.updateChatMessage(targetAssistantMessageId, (current) => ({
						...current,
						content: current.content + delta,
						status: 'streaming',
					}));
					await this.postState();
				},
				onToolCall: async (tool, args, toolCallId, requiresApproval) => {
					closeCurrentAssistantSegment();
					toolStartedAt.set(toolCallId, Date.now());
					this.fluxHooks.toolStart(tool.name, args);
					telemetry.track(
						'tool.call',
						{
							tool: tool.name,
							category: tool.category,
							requiresApproval,
							argsChars: this.stringifyForPreview(args).length,
						},
						{ chatId, toolCallId },
					);
					// 模型一旦发出 tool_call，就先落一条执行记录。
					// 这样即使后面还在等审批，用户也能看到“AI 想调用什么工具、参数是什么”。
					this.upsertToolExecution({
						id: toolCallId,
						createdAt: Date.now(),
						toolName: tool.name,
						category: tool.category,
						status: requiresApproval ? 'pending_approval' : 'running',
						argsPreview: this.stringifyForPreview(args),
					});
					await this.postState();
				},
				onToolChunk: async (_tool, chunk, toolCallId) => {
					// 流式工具会通过 ctx.stream 持续吐 chunk。
					// 这里把 chunk 追加到对应 tool_call 的 liveOutput，工具面板就能实时刷新。
					this.updateToolExecution(toolCallId, (current) => ({
						...current,
						status: 'running',
						liveOutput: `${current.liveOutput ?? ''}${chunk}`,
					}));
					await this.postState();
				},
				onToolResult: async (_tool, result, toolCallId) => {
					this.fluxHooks.toolResult(_tool.name, result);
					const startedAt = toolStartedAt.get(toolCallId);
					telemetry.track(
						'tool.result',
						{
							tool: _tool.name,
							ok: !this.isToolErrorResult(result),
							durationMs: startedAt ? Date.now() - startedAt : undefined,
							resultChars: this.stringifyForPreview(result).length,
						},
						{ chatId, toolCallId },
					);
					// handler 返回最终结果后，把原始结果转换成 UI 可展示的 ToolResultView。
					// 当前只有 text/json 两种，后续可以在 buildToolResultView 里扩展 terminal/diff/table。
					this.updateToolExecution(toolCallId, (current) => ({
						...current,
						status: this.isToolErrorResult(result) ? 'error' : 'done',
						resultView: this.buildToolResultView(result),
					}));
					shouldStartNewAssistantMessage = true;
					await this.postState();
				},
				onToolStart: async (tool, args, toolCallId) => {
					// approval 为 never 的工具直接执行；其它工具统一走 webview 可见审批。
					if (tool.approval === 'never') {
						return true;
					}

					return this.requestToolApproval(tool, args, toolCallId);
				},
			});
			telemetry.track(
				'chat.done',
				{
					steps: result.steps,
					durationMs: Date.now() - chatStartedAt,
					answerChars: result.lastAssistantText.length,
				},
				{ chatId },
			);
			this.setStatus('ready');
		} catch (error) {
			telemetry.track(
				'chat.error',
				{
					code: error instanceof LLMError ? error.code : 'UNKNOWN',
					aborted: abortController.signal.aborted,
					durationMs: Date.now() - chatStartedAt,
				},
				{ chatId },
			);
			log().error('chat failed', error);
			this.setStatus('error', error instanceof Error ? error.message : undefined);
			if (abortController.signal.aborted) {
				const targetAssistantMessageId = ensureAssistantMessage();
				this.updateChatMessage(targetAssistantMessageId, (current) => ({
					...current,
					status: current.content.trim() ? 'done' : 'error',
					content: current.content.trim() ? current.content : '已停止生成。',
				}));
				return;
			}

			const errorMessage = error instanceof Error ? error.message : '请求模型失败，请稍后重试。';
			void vscode.window.showErrorMessage(`codeWiz 请求失败：${errorMessage}`);
			const targetAssistantMessageId = ensureAssistantMessage();
			this.updateChatMessage(targetAssistantMessageId, (current) => ({
				...current,
				content: current.content || errorMessage,
				status: 'error',
			}));
			await this.postWebviewMessage({
				type: 'webview/error',
				message: errorMessage,
			});
		} finally {
			if (this.activeChatAbortController === abortController) {
				this.activeChatAbortController = undefined;
			}
			this.fluxHooks.stop(
				this.chatMessages.find((item) => item.id === currentAssistantMessageId)?.content,
			);
			this.isStreaming = false;
			this.chatMessages = this.chatMessages
				.map((current) => {
					if (current.role !== 'assistant' || current.status !== 'streaming') {
						return current;
					}
					return {
						...current,
						status: current.content.trim() ? 'done' : 'error',
						content: current.content.trim() ? current.content : '模型没有返回内容。',
					} satisfies ChatMessageState;
				})
				.filter(
					(current) =>
						current.role !== 'assistant' || current.content.trim() || current.status === 'error',
				);
			await this.postState();
		}
	}

	/**
	 * 停止当前正在生成的回复
	 */
	private async stopMessage() {
		telemetry.track('chat.stop', { pendingApprovals: this.toolApprovalResolvers.size });
		this.setStatus('ready');
		// 停止按钮只做一件事：中止当前 AbortController。
		// 真正的状态收尾统一放在 sendMessage 的 finally 里，避免分散处理。
		this.activeChatAbortController?.abort();
		// 如果 agent loop 正卡在“等待用户审批”，停止生成时必须把这些 Promise 解开。
		// 否则 runAgent 会一直等用户点击，导致本轮对话无法真正结束。
		for (const [requestId, resolver] of this.toolApprovalResolvers) {
			resolver(false);
			this.toolApprovalResolvers.delete(requestId);
		}
		this.pendingToolApprovals = [];
	}

	private async handleToolApprovalResponse(requestId: string, approved: boolean) {
		// 用户在 webview 工具面板里点击允许/拒绝后，会回到这里。
		// 这里只移除“是否显示审批按钮”的 pending 状态，执行卡片本身仍保留在 executions 里。
		// 然后 resolve 对应 Promise，让 runAgent 继续执行或写入 user_denied。
		this.pendingToolApprovals = this.pendingToolApprovals.filter((item) => item.id !== requestId);
		if (this.pendingToolApprovals.length === 0 && this.isStreaming) {
			this.setStatus('generating');
		}
		const resolver = this.toolApprovalResolvers.get(requestId);
		this.toolApprovalResolvers.delete(requestId);
		resolver?.(approved);
		telemetry.track('tool.approval', { approved }, { toolCallId: requestId });

		this.updateToolExecution(requestId, (current) => ({
			...current,
			status: approved ? 'running' : 'denied',
		}));
		await this.postState();
	}

	private async requestToolApproval(
		tool: AgentTool,
		args: Record<string, unknown>,
		requestId: string,
	): Promise<boolean> {
		// requestToolApproval 会把“同步函数调用”变成“等待 UI 的异步流程”：
		// 1. 创建审批按钮状态；
		// 2. 推送给 webview 展示；
		// 3. 返回一个 Promise；
		// 4. 等 handleToolApprovalResponse 在用户点击后 resolve。
		const approval: ToolApprovalRequestState = {
			id: requestId,
			toolName: tool.name,
			argsPreview: this.stringifyForPreview(args),
			summary: `${tool.name} 需要你的批准后才能执行。`,
		};
		this.pendingToolApprovals = [...this.pendingToolApprovals, approval];
		this.setStatus('approval');
		void this.notifyApprovalRequired();
		this.upsertToolExecution({
			id: requestId,
			createdAt: Date.now(),
			toolName: tool.name,
			category: tool.category,
			status: 'pending_approval',
			argsPreview: this.stringifyForPreview(args),
		});
		await this.postState();

		return new Promise((resolve) => {
			// resolver 保存下来后，agent loop 会停在 await 处；
			// webview 回传审批结果时再取出来调用。
			this.toolApprovalResolvers.set(requestId, resolve);
		});
	}

	/**
	 * 构建聊天请求消息
	 * @returns 聊天请求消息
	 */
	private buildChatRequestMessages(): LLMMessage[] {
		// 发给模型的 messages 由“编辑器上下文 + 历史聊天消息”两部分组成。
		// 这样模型既能看到用户刚选中的代码，也能看到当前对话历史。
		const messages: LLMMessage[] = [];
		//// TODO 这里是系统提示词，初始构造
		const systemPromptParts = [
			PRODUCT_INFORMATION,
			TONE_AND_FORMATTING,
			'Tool routing rules:',
			'- For broad project analysis, codebase exploration, architecture review, investigation, or multi-step research, call sub_agent first and delegate the task with permissionMode="plan".',
			'- Use terminal_execute only when the user asks to run a specific shell command, build, test, install, or inspect a precise file/command output.',
			'- Do not replace a sub_agent delegation with ad-hoc ls/cat/rg commands unless the user explicitly asks for terminal commands.',
			'- If sub_agent times out or fails, report that failure and ask the user whether to retry or adjust settings; do not silently switch to terminal_execute.',
		];

		if (this.latestContextMessage) {
			systemPromptParts.push(
				'You are helping the user inside a VS Code sidebar.',
				'Use the following editor context when it is relevant.',
				`Context Type: ${this.latestContextMessage.title}`,
				`File: ${this.latestContextMessage.fileName}`,
				`Language: ${this.latestContextMessage.language}`,
				'Context Content:',
				this.latestContextMessage.content,
			);
		}

		messages.push({
			role: 'system',
			content: systemPromptParts.join('\n'),
		});

		for (const message of this.chatMessages) {
			if (!message.content.trim()) {
				continue;
			}
			if (message.status === 'error') {
				continue;
			}
			messages.push({
				role: message.role,
				content: message.content,
			});
		}

		return messages;
	}
	/**
	 * 构建子代理共享上下文
	 * @returns 子代理共享上下文
	 * @description 构建子代理共享上下文，包含工作根目录、编辑器上下文、最近消息等。
	 */
	private buildSubAgentSharedContext(): SubAgentSharedContext {
		const recentMessages = this.chatMessages
			.filter((message) => message.status !== 'error' && message.content.trim())
			// 只允许添加最近 2 条消息，太多上下文不符合子代理是一个函数帧的设计理念
			.slice(-2)
			.map((message) => ({
				role: message.role,
				content: message.content,
			}));

		return {
			workspaceRoot: this.getWorkspaceCwd(),
			editorContext: this.latestContextMessage
				? {
						title: this.latestContextMessage.title,
						fileName: this.latestContextMessage.fileName,
						language: this.latestContextMessage.language,
						content: this.latestContextMessage.content,
					}
				: undefined,
			recentMessages,
		};
	}

	/**
	 * 更新聊天消息状态
	 * @param messageId 消息 ID
	 * @param updater 更新函数，接收当前消息状态，返回新的状态
	 */
	private updateChatMessage(
		messageId: string,
		updater: (message: ChatMessageState) => ChatMessageState,
	) {
		// 统一通过 id 更新某一条消息，避免在多个流式分支里手写重复 map 逻辑。
		this.chatMessages = this.chatMessages.map((message) =>
			message.id === messageId ? updater(message) : message,
		);
	}

	/**
	 * 更新工具执行状态
	 * @param nextExecution 新的工具执行状态
	 * @returns
	 */
	private upsertToolExecution(nextExecution: ToolExecutionState) {
		// upsert 用于处理同一条 tool_call 的多阶段更新：
		// pending_approval -> running -> done/error。
		// 新记录按发生顺序追加，并限制最多 20 条，避免时间线无限增长。
		const existing = this.toolExecutions.find((item) => item.id === nextExecution.id);
		if (!existing) {
			this.toolExecutions = [...this.toolExecutions, nextExecution].slice(-20);
			return;
		}
		this.updateToolExecution(nextExecution.id, (current) => ({
			...current,
			...nextExecution,
			// 同一次 tool_call 后续只更新状态/结果，不改变它在对话时间线里的原始位置。
			createdAt: current.createdAt,
		}));
	}
	/**
	 * 更新工具执行状态
	 * @param executionId 工具执行 ID
	 * @param updater 更新函数，接收当前工具执行状态，返回新的状态
	 */
	private updateToolExecution(
		executionId: string,
		updater: (execution: ToolExecutionState) => ToolExecutionState,
	) {
		// 所有工具执行状态更新都按 tool_call id 精确定位。
		// 不能按 toolName 更新，因为同一个工具可能在一轮对话里被调用多次。
		this.toolExecutions = this.toolExecutions.map((execution) =>
			execution.id === executionId ? updater(execution) : execution,
		);
	}
	/**
	 * 构建工具执行结果视图
	 * @param result 工具执行结果
	 * @returns 工具执行结果视图
	 */
	private buildToolResultView(result: unknown): ToolResultView {
		// 把 handler 的任意返回值收敛成前端可渲染的视图模型。
		//// TODO 这里是以后做“差异化展示”的扩展点，比如：
		// - RAG 命中走引用列表
		// - 文件修改走 diff view
		if (this.isTerminalToolResult(result)) {
			// terminal 的实时 stdout 已经通过 liveOutput 在侧边栏里流式展示；
			// 这里的 resultView 只负责补终态元信息，避免把整段输出重复渲染两遍。
			return {
				type: 'terminal',
				command: result.command,
				cwd: result.cwd,
				exitCode: result.exitCode,
				timedOut: result.timedOut,
				truncated: result.truncated,
			};
		}
		if (typeof result === 'string') {
			return {
				type: 'text',
				text: result,
			};
		}
		return {
			type: 'json',
			json: this.stringifyForPreview(result),
		};
	}
	/**
	 * 序列化值为预览字符串
	 * @param value 要序列化的值
	 * @returns 预览字符串
	 */
	private stringifyForPreview(value: unknown): string {
		// 工具参数和 JSON 结果都先在扩展侧序列化成字符串，
		// 避免 webview 渲染时遇到循环引用或不可序列化对象直接崩。
		try {
			return JSON.stringify(value, null, 2);
		} catch {
			return String(value);
		}
	}
	/**
	 * 判断工具执行结果是否为错误
	 * @param result 工具执行结果
	 * @returns 是否为错误
	 */
	private isToolErrorResult(result: unknown): boolean {
		// agent loop 约定工具失败会回填 { error, retryable } 这类结构。
		// 面板用这个轻量判断把执行卡片标成 error。
		return (
			typeof result === 'object' &&
			result !== null &&
			'error' in result &&
			Boolean((result as { error?: unknown }).error)
		);
	}

	private isTerminalToolResult(result: unknown): result is {
		command: string;
		cwd: string;
		exitCode: number;
		timedOut: boolean;
		truncated: boolean;
	} {
		// terminal 工具成功执行后的返回结构是固定的；
		// 用类型守卫把它识别出来后，就可以在 buildToolResultView 里走专门视图。
		return (
			typeof result === 'object' &&
			result !== null &&
			'command' in result &&
			'cwd' in result &&
			'exitCode' in result &&
			'timedOut' in result &&
			'truncated' in result &&
			typeof (result as { command?: unknown }).command === 'string' &&
			typeof (result as { cwd?: unknown }).cwd === 'string' &&
			typeof (result as { exitCode?: unknown }).exitCode === 'number' &&
			typeof (result as { timedOut?: unknown }).timedOut === 'boolean' &&
			typeof (result as { truncated?: unknown }).truncated === 'boolean'
		);
	}

	private getWorkspaceCwd(): string | undefined {
		return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	}

	private getSubAgentTimeoutMs(): number {
		const codewizSettings = this.extensionContext.globalState.get<Partial<CodeWizSettings>>(
			CODEWIZ_SETTINGS_STORAGE_KEY,
		);
		if (codewizSettings?.defaultTimeoutMs && codewizSettings.defaultTimeoutMs > 0) {
			return codewizSettings.defaultTimeoutMs;
		}

		// 兼容旧版本存放在 terminalSettings 中的秒级配置。
		const stored = this.extensionContext.globalState.get(
			TERMINAL_SETTINGS_STORAGE_KEY,
			DEFAULT_TERMINAL_SETTINGS,
		);
		return (
			(stored.subAgentTimeoutSeconds ?? DEFAULT_TERMINAL_SETTINGS.subAgentTimeoutSeconds) * 1000
		);
	}

	private getHtml(webview: vscode.Webview) {
		// React bundle 和样式都来自扩展打包产物 dist/webview。
		const scriptUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'main.js'),
		);
		const styleUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'main.css'),
		);
		// 每次生成一个随机 nonce，配合 CSP 只允许当前这次注入的脚本执行。
		const nonce = crypto.randomUUID().replace(/-/g, '');

		// 这里返回的是 Webview 的宿主 HTML。
		// 页面本身很薄，只负责挂载一个 root 节点，再加载 React 打出来的 bundle。
		// CSP 配置比较严格：
		// 1. default-src 'none'：默认不允许加载任何资源
		// 2. style-src 允许当前 webview 来源和内联样式
		// 3. script-src 只允许带当前 nonce 的脚本执行
		//
		// 原理：
		// Webview 看起来像网页，但它运行在 VS Code 提供的受限容器里。
		// 这里手写 HTML 的目的不是做页面，而是搭一个最小宿主壳：
		// - 提供 root 节点给 React 挂载
		// - 明确允许哪些资源被加载
		// - 用 nonce + CSP 限制脚本来源，降低注入风险
		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1.0" />
	<meta
		http-equiv="Content-Security-Policy"
		content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';"
	/>
	<title>codeWiz</title>
</head>
<body>
	<div id="root"></div>
	<link rel="stylesheet" href="${styleUri}" />
	<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
	}
}

let activeProvider: CodeWizSidebarProvider | undefined;

export function activate(context: vscode.ExtensionContext) {
	// 扩展激活时只创建一个 provider 实例，作为整个侧边栏的状态中枢。
	//
	// 原理：
	// activate 是扩展入口，只会在扩展被真正唤起时执行。
	// 这里完成两件事：
	// 1. 注册侧边栏 provider，让 VS Code 知道如何创建 codeWiz 的 webview
	// 2. 注册命令，让编辑器里的右键菜单/命令面板可以把上下文送进侧边栏
	const provider = new CodeWizSidebarProvider(context.extensionUri, context);
	activeProvider = provider;

	// level 直接从 globalState 读，保证设置保存后立即生效，无需重启。
	const telemetryDir = initTelemetry(context, () => {
		const stored = context.globalState.get(CODEWIZ_SETTINGS_STORAGE_KEY, DEFAULT_CODEWIZ_SETTINGS);
		return stored.telemetryLevel ?? 'metrics';
	});

	// 一键打开日志目录，排障入口。
	const openLogFolderCommand = vscode.commands.registerCommand(
		'codeWiz.openLogFolder',
		async () => {
			await vscode.env.openExternal(vscode.Uri.file(telemetryDir));
		},
	);

	// 所有入口命令都先把 codeWiz 侧边栏打开，再决定是否往里面发送数据。
	// 这样用户从右键菜单触发命令时，能够立即看到结果落在侧边栏里。
	const revealSidebar = async () => {
		// 先打开容器视图，再发送消息，避免消息发出时 webview 还没创建。
		await vscode.commands.executeCommand('workbench.view.extension.codeWiz');
	};

	// 菜单功能 打开侧边栏
	const openSidebarCommand = vscode.commands.registerCommand('codeWiz.openSidebar', async () => {
		await revealSidebar();
	});

	// 菜单功能 将选中代码传到 codeWiz
	const addSelectedCodeCommand = vscode.commands.registerCommand(
		'codeWiz.addSelectedCode',
		async () => {
			// 这个命令服务于“基于选中片段继续提问/处理”的场景。
			//
			// 原理：
			// 命令不直接操纵前端 DOM，而是把编辑器上下文转成结构化消息发给 provider，
			// 再由 provider 刷新整页状态，让页面自然渲染出新的上下文卡片。
			const editor = vscode.window.activeTextEditor;
			if (!editor || editor.selection.isEmpty) {
				vscode.window.showWarningMessage('请先选中一段代码。');
				return;
			}

			const document = editor.document;
			// 只取当前选区文本，不发送整篇文件。
			const content = document.getText(editor.selection);

			await revealSidebar();
			provider.postMessage({
				type: 'selectedCode',
				title: '选中代码',
				fileName: document.fileName,
				language: document.languageId,
				content,
			});
		},
	);

	// 菜单功能 将当前文件传到 codeWiz
	const addCurrentFileCommand = vscode.commands.registerCommand(
		'codeWiz.addCurrentFile',
		async () => {
			// 这个命令服务于“把当前文件整体作为上下文”的场景。
			//
			// 原理：
			// 和“选中代码”命令一样，本质也是收集编辑器上下文 -> 转消息 -> 刷新状态。
			// 区别只是这里取的是整篇文件正文，便于后续做整文件级的分析或修改建议。
			const editor = vscode.window.activeTextEditor;
			if (!editor) {
				vscode.window.showWarningMessage('当前没有打开的文件。');
				return;
			}

			const document = editor.document;

			await revealSidebar();
			// 当前文件命令会把整篇文件正文发送给侧边栏，用于后续对整文件做分析或处理。
			provider.postMessage({
				type: 'currentFile',
				title: '当前文件',
				fileName: document.fileName,
				language: document.languageId,
				content: document.getText(),
			});
		},
	);

	context.subscriptions.push(
		// 统一交给 subscriptions 托管，扩展卸载或停用时会自动释放这些资源。
		vscode.window.registerWebviewViewProvider(CodeWizSidebarProvider.viewType, provider),
		openSidebarCommand,
		addSelectedCodeCommand,
		addCurrentFileCommand,
		openLogFolderCommand,
	);
}

export function deactivate() {
	activeProvider?.dispose();
	activeProvider = undefined;
}
