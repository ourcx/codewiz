import {
	discussionNotes,
	planPeerRound,
	runPeerDiscussion,
	type PeerExchange,
} from './agent/peer-round.js';
import {
	EXECUTION_PERMISSION_OPTIONS,
	isExecutionPermissionMode,
	resolveExecutionPermissionMode,
} from './shared/execution-permissions.js';
import { terminalToolNeedsApproval } from './agent/terminal/commandGuard.js';
import * as vscode from 'vscode';
import * as crypto from 'node:crypto';
import { realpath } from 'node:fs/promises';
import * as path from 'node:path';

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
	CodexTaskExecutor,
	makeBuiltinEchoTool,
	makeSubAgentTool,
	makeTaskControlTools,
	makeTerminalTool,
	MainAiSubAgentProvider,
	runAgent,
	type RunAgentOptions,
	TaskManager,
	TraeCliSubAgentProvider,
	ToolRegistry,
	WorkspaceFileSandbox,
} from './agent/index.js';
import type {
	AgentTool,
	SubAgentSharedContext,
	TaskContextRef,
	TaskRecord,
} from './agent/index.js';
import type { LLMMessage } from './chat/basics/message.js';
import type {
	ChatMessageState,
	EditorContextEntry,
	ExtensionToWebviewMessage,
	TaskCardState,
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
import { TaskServiceClient, type SidebarTaskService } from './agent/tasks/serviceClient.js';
import { TASK_CONTEXT_REF_CHARS } from './agent/tasks/types.js';
import { loadNativeModels } from './agent/executors/codex/models.js';
import { runCodexConversation } from './agent/executors/codex/conversation.js';
import { GeminiTaskExecutor } from './agent/executors/gemini.js';
import { loadPiModels, PiTaskExecutor, runPiConversation } from './agent/executors/pi.js';
import { TraexTaskExecutor } from './agent/executors/traex.js';
import {
	TASK_BACKEND_LABEL,
	isTaskBackend,
	normalizeChatParticipants,
	resolveDiscussionRounds,
	type AgentDefaults,
	type AgentModelCatalogs,
	type ChatAssistant,
	type ExecutionRoute,
	type TaskBackend,
} from './shared/agent-routing.js';
import { readAgentInventory } from './workbench/agent-inventory.js';
import { CodeWizWorkbench } from './workbench/panel.js';
import { WorkbenchSessionStore, type FrozenTurnContext } from './workbench/session-store.js';
import { openTaskDiffDocument } from './agent/tasks/vscodeArtifacts.js';
import {
	EditorContextStore,
	editorContextLimit,
	editorDocumentHash,
} from './shared/editor-context.js';
import type {
	ContextFreshness,
	DiscussionContextSnapshot,
	WorkbenchSnapshot,
} from './shared/workbench.js';
import { WorkspaceCheckpointManager } from './agent/checkpoint/workspaceCheckpoint.js';

/** 普通 LLM 配置序列化到 globalState，便于扩展重启后恢复。 */
const LLM_SETTINGS_STORAGE_KEY = 'codeWiz.llmSettings';
/** 终端配置序列化到 globalState，便于扩展重启后恢复。 */
const TERMINAL_SETTINGS_STORAGE_KEY = 'codeWiz.terminalSettings';
/** API Key 单独放到 VS Code secrets，避免和普通配置一起明文持久化。 */
const LLM_API_KEY_SECRET_KEY = 'codeWiz.llmApiKey';
/** codewiz 的基本设置 */
const CODEWIZ_SETTINGS_STORAGE_KEY = 'codeWiz.settings';

const GEMINI_SETTINGS_STORAGE_KEY = 'codeWiz.geminiSettings';
const GEMINI_API_KEY_SECRET_KEY = 'codeWiz.geminiApiKey';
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
type ChatSendMessage = Extract<WebviewToExtensionMessage, { type: 'chat/send' }>;

type PeerTurn = {
	controller: AbortController;
	contexts: EditorContextEntry[];
	exchange: PeerExchange;
	leadExecutors?: TaskBackend[];
	leadModels?: AgentDefaults['models'];
	history: readonly LLMMessage[];
	prompt: string;
	userMessageId: string;
};

function peerLabel(agent: ChatAssistant): string {
	return isTaskBackend(agent) ? TASK_BACKEND_LABEL[agent] : '已配置接口';
}

class CodeWizSidebarProvider implements vscode.WebviewViewProvider {
	public static readonly viewType = 'codeWiz.sidebar';
	private view?: vscode.WebviewView;
	private readonly workbench: CodeWizWorkbench;
	private readonly editorContext = new EditorContextStore();
	private offeredWorkbench = false;
	private readonly composerDrafts: Array<{ id: string; text: string }> = [];
	private readonly statusBarItem: vscode.StatusBarItem;
	private turnContexts: EditorContextEntry[] | undefined;
	// 扩展侧维护当前页面路由，webview 刷新后可以重新恢复到正确页面。
	private activePage: WebviewPage = 'home';
	// 聊天记录和生成状态也放在扩展侧，避免 webview 刷新后丢失当前会话。
	private chatMessages: ChatMessageState[] = [];
	// 保存完整的 LLM 跨轮轨迹（含 assistant.toolCalls 与 role:'tool'），解决跨轮工具失忆问题。
	private conversationHistory: LLMMessage[] = [];
	private readonly conversationId: string;
	private readonly sessionStore: WorkbenchSessionStore;
	private frozenTurns: Record<string, FrozenTurnContext> = {};
	private continuation?: { id: string; title: string; previousAttachments: EditorContextEntry[] };
	private restoredMessageCount?: number;
	private lastAssistant?: ChatAssistant;
	private lastAssistantModel?: string;
	private nativeModels: AgentModelCatalogs = {};
	private modelLoad?: Promise<void>;
	private modelsLoadedAt = 0;
	private activeUserMessageId = '';
	private isStreaming = false;
	private chatPreparing = false;
	private peerRound?: { controller: AbortController; continuous: boolean; conclude: boolean };
	private peerRoundIndex = 0;
	private discussionContext?: DiscussionContextSnapshot;
	private get chatBusy() {
		return this.chatPreparing || this.isStreaming || Boolean(this.peerRound);
	}
	private activeChatAbortController?: AbortController;
	private postStateTimer?: ReturnType<typeof setTimeout>;
	private postStateVersion = 0;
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
	private readonly checkpointManager = new WorkspaceCheckpointManager();
	private readonly taskManager: SidebarTaskService;
	// 文件快照由 WorkspaceCheckpointManager 负责；这里保存同一轮开始前的 UI 边界。
	// 回退成功后按计数截断消息、LLM 历史和工具时间线，使后续 LLM 请求也从恢复后的会话继续。
	private readonly turnBoundaries = new Map<
		string,
		{ messageCount: number; toolExecutionCount: number; historyCount: number }
	>();

	public constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly extensionContext: vscode.ExtensionContext,
	) {
		this.sessionStore = new WorkbenchSessionStore(extensionContext.workspaceState, () => {
			log().warn('CodeWiz 工作项保存失败。');
			telemetry.track('workbench.session.save_failed');
		});
		const restored = this.sessionStore.load();
		this.conversationId = restored?.conversationId ?? crypto.randomUUID();
		if (restored) {
			this.chatMessages = restored.messages;
			this.conversationHistory = restored.history;
			this.toolExecutions = restored.tools;
			this.frozenTurns = restored.contexts;
			this.discussionContext = Object.values(this.frozenTurns)
				.reverse()
				.find((entry) => entry.discussion)?.discussion;
			this.restoredMessageCount = restored.messages.length;
		}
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
		// 初始化后台执行任务管理器（Codex App Server），将任务生命周期与主对话解耦。
		const taskStorageBase =
			this.extensionContext.storageUri?.fsPath ?? this.extensionContext.globalStorageUri.fsPath;
		const servicePort = Number(process.env.CODEWIZ_TASK_PORT);
		const taskWorkspace = this.getWorkspaceCwd();
		const remoteTasks =
			taskWorkspace && Number.isInteger(servicePort) && servicePort > 0 && servicePort <= 65535;
		this.taskManager = remoteTasks
			? new TaskServiceClient(
					servicePort,
					process.env.CODEWIZ_TASK_TOKEN ?? '',
					taskWorkspace,
					() => this.schedulePostState(),
				)
			: new TaskManager({
					executor: new CodexTaskExecutor({ codexBinary: process.env.CODEWIZ_CODEX_PATH }),
					additionalExecutors: [
						new GeminiTaskExecutor(
							() => this.getGeminiSettings(),
							() => {
								const tools = new ToolRegistry();
								for (const name of ['read_workspace_file', 'terminal_execute']) {
									const tool = this.toolRegistry.resolve(name);
									if (tool) {
										tools.register(tool);
									}
								}
								return tools;
							},
						),
						new TraexTaskExecutor(),
						new PiTaskExecutor(),
					],
					storageDir: path.join(taskStorageBase, 'tasks'),
					onChange: () => this.schedulePostState(),
					onTrack: (name, props) => telemetry.track(name, props),
				});
		this.workbench = new CodeWizWorkbench(
			extensionUri,
			extensionContext.workspaceState,
			this.editorContext,
			this.taskManager,
			{
				refresh: () => this.postState(),
				resumeWorkItem: (turnId) => this.resumeWorkItem(turnId),
				openTurnAttachment: (turnId, attachmentId) => this.openTurnAttachment(turnId, attachmentId),
				checkTurnContext: (turnId) => this.checkTurnContext(turnId),
				readAgentInventory: async () => {
					const [gemini, settings] = await Promise.all([
						this.getGeminiSettings(),
						this.getSettings(),
					]);
					const inventory = await readAgentInventory(
						this.getWorkspaceCwd() ?? this.extensionUri.fsPath,
						{
							model: gemini.model,
							configured: Boolean(gemini.apiKey.trim()),
						},
					);
					for (const agent of inventory.agents) {
						const model = settings.agentDefaults?.models[agent.agent]?.trim();
						if (model) agent.settings.unshift({ label: 'CodeWiz 默认模型', value: model });
					}
					return inventory;
				},
				respondToolApproval: (id, approved) => this.handleToolApprovalResponse(id, approved),
				applyCapability: async ({ title, text }) => {
					this.activePage = 'home';
					this.composerDrafts.push({
						id: crypto.randomUUID(),
						text: `参考已保存的方法「${title}」：\n\n${text}`,
					});
					await vscode.commands.executeCommand('workbench.view.extension.codeWiz');
					await this.postState();
				},
			},
		);
		void this.taskManager
			.init()
			.then(() => this.schedulePostState())
			.catch((error) => {
				log().warn('任务服务初始化失败', error);
			});

		// 注册面向主对话的任务调控与只读证据工具（核心编排层，不自造写工具轮子）。
		for (const taskTool of makeTaskControlTools({
			taskManager: this.taskManager,
			getWorkspaceRoot: () => this.getPreferredWorkspaceRoot(),
			getConversationId: () => this.conversationId,
			getOriginMessageId: () => this.activeUserMessageId || crypto.randomUUID(),
			getDefaultContextRefs: () => this.buildDefaultTaskContextRefs(),
		})) {
			this.toolRegistry.register(taskTool);
		}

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
					() => this.getSettings().then((settings) => settings.terminalSettings),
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
		// 终端工具（通过可选回调注入 VS Code 工作区与审批弹窗，解耦核心工具对 vscode 的强依赖）
		this.toolRegistry.register(
			makeTerminalTool(() => this.getSettings().then((settings) => settings.terminalSettings), {
				getWorkspaceRoot: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
				requestApproval: async (command) => {
					const ok = await vscode.window.showWarningMessage(
						`AI 请求执行终端命令：${command}`,
						{ modal: true },
						'允许',
						'拒绝',
					);
					return ok === '允许';
				},
			}),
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
		webviewView.onDidDispose(() => {
			if (this.view === webviewView) this.view = undefined;
		});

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
		if (
			!this.offeredWorkbench &&
			vscode.window.tabGroups.all.every((group) => !group.tabs.length)
		) {
			this.workbench.open(undefined, true);
		}
		this.offeredWorkbench = true;
	}

	public openWorkbench() {
		this.workbench.open();
	}

	public addEditorContext(document: vscode.TextDocument, selection?: vscode.Range) {
		this.editorContext.add(document, selection);
		void this.postState();
	}

	public async dispose() {
		this.workbench.dispose();
		if (this.postStateTimer) {
			clearTimeout(this.postStateTimer);
			this.postStateTimer = undefined;
		}
		this.fluxHooks.endSession();
		this.taskManager.dispose();
		// 确保在扩展卸载时，所有检查点都被释放。
		this.scheduleSessionSave();
		await Promise.all([this.checkpointManager.dispose(), this.sessionStore.flush()]);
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
					this.refreshNativeModels();
					await this.postState();
					return;
				case 'navigation/change':
					this.activePage = message.page;
					if (message.page === 'settings') this.refreshNativeModels();
					await this.postState();
					return;
				case 'settings/save':
					await this.saveSettings(message.settings);
					await this.postState();
					return;
				case 'context/add-editor':
					await vscode.commands.executeCommand(
						vscode.window.activeTextEditor?.selection.isEmpty !== false
							? 'codeWiz.addCurrentFile'
							: 'codeWiz.addSelectedCode',
					);
					return;
				case 'context/remove':
					this.editorContext.remove(message.id);
					await this.postState();
					return;
				case 'context/clear':
					this.editorContext.clear();
					await this.postState();
					return;
				case 'workbench/open':
					this.workbench.open(message.tab);
					return;
				case 'workbench/cancel-continuation':
					if (this.continuation) this.editorContext.entries = this.continuation.previousAttachments;
					this.continuation = undefined;
					await this.postState();
					return;
				case 'composer/draft-consumed':
					if (this.composerDrafts[0]?.id === message.id) {
						this.composerDrafts.shift();
						if (this.composerDrafts.length) await this.postState();
					}
					return;
				case 'chat/send':
					await this.sendChatRequest(message);
					return;
				case 'chat/conclude':
					if (this.peerRound?.continuous) {
						this.peerRound.conclude = true;
						await this.postState();
					}
					return;
				case 'chat/stop':
					await this.stopMessage();
					return;
				case 'tool/approval-response':
					await this.handleToolApprovalResponse(message.requestId, message.approved);
					return;
				case 'checkpoint/rollback':
					// 确保在回滚检查点后，刷新状态，避免“回滚后状态还是旧的”。
					await this.rollbackCheckpoint(message.checkpointId);
					return;
				case 'task/cancel':
					await this.taskManager.cancelTask(message.taskId);
					await this.postState();
					return;
				case 'task/approval-response':
					await this.taskManager.respondApproval(
						message.taskId,
						message.approvalId,
						message.approved,
					);
					await this.postState();
					return;
				case 'task/reconcile':
					await this.taskManager.reconcileTask(message.taskId);
					await this.postState();
					return;
				case 'task/review':
					await this.taskManager.startReview(message.taskId);
					await this.postState();
					return;
				case 'task/explain':
					await this.explainTaskInChat(message.taskId);
					return;
				case 'task/open-diff':
					await openTaskDiffDocument(this.taskManager, message.taskId);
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

	private schedulePostState(delayMs = 40) {
		if (this.postStateTimer) {
			return;
		}
		this.postStateTimer = setTimeout(() => {
			this.postStateTimer = undefined;
			void this.postState();
		}, delayMs);
	}

	private freezeTurn(
		turnId: string,
		attachments: EditorContextEntry[],
		discussion?: DiscussionContextSnapshot,
	) {
		this.frozenTurns = { ...this.frozenTurns, [turnId]: { attachments, discussion } };
	}

	private async resumeWorkItem(turnId: string) {
		if (this.chatBusy) throw new Error('请先结束当前回复，再继续这项工作。');
		const turn = this.chatMessages.find((entry) => entry.role === 'user' && entry.id === turnId);
		const frozen = this.frozenTurns[turnId];
		if (!turn || !frozen) throw new Error('这项工作的上下文已不在当前工作区。');
		const id = turn.workItemId ?? turn.id;
		this.continuation = {
			id,
			title: (
				this.chatMessages.find((message) => message.id === id)?.content ?? turn.content
			).slice(0, 120),
			previousAttachments: this.continuation?.previousAttachments ?? this.editorContext.entries,
		};
		this.editorContext.entries = frozen.attachments;
		this.activePage = 'home';
		telemetry.track('workbench.session.resume', { attachmentCount: frozen.attachments.length });
		await vscode.commands.executeCommand('workbench.view.extension.codeWiz');
		await this.postState();
	}

	private async openTurnAttachment(turnId: string, attachmentId: string) {
		const turn = this.frozenTurns[turnId];
		const entry = turn?.attachments.find(({ id }) => id === attachmentId);
		if (!entry) throw new Error('找不到这份上下文快照。');
		const limit = editorContextLimit(turn.attachments.length);
		const content = entry.content.slice(0, limit);
		const document = await vscode.workspace.openTextDocument({
			language: 'plaintext',
			content: [
				entry.fileName,
				entry.lineStart ? `第 ${entry.lineStart}–${entry.lineEnd} 行` : '',
				entry.dirty ? '来自未保存的编辑器快照' : '附件快照',
				entry.truncated || entry.content.length > limit ? '正文已按对话上下文预算截断' : '',
				'',
				content,
			].join('\n'),
		});
		await vscode.window.showTextDocument(document, { preview: true });
	}

	private async checkTurnContext(turnId: string): Promise<Record<string, ContextFreshness>> {
		const turn = this.frozenTurns[turnId];
		if (!turn) throw new Error('找不到这项工作的上下文。');
		const entries = await Promise.all(
			turn.attachments.map(async (entry): Promise<[string, ContextFreshness]> => {
				try {
					if (!entry.documentUri || !entry.documentHash) return [entry.id, 'unavailable'];
					const uri = vscode.Uri.parse(entry.documentUri);
					const current = vscode.workspace.textDocuments.find(
						({ uri }) => uri.toString() === entry.documentUri,
					);
					const document =
						current ??
						(uri.scheme === 'file' ? await vscode.workspace.openTextDocument(uri) : undefined);
					return [
						entry.id,
						document
							? editorDocumentHash(document.getText()) === entry.documentHash
								? 'current'
								: 'changed'
							: 'unavailable',
					];
				} catch {
					return [entry.id, 'unavailable'];
				}
			}),
		);
		telemetry.track('workbench.context.check', { attachmentCount: entries.length });
		return Object.fromEntries(entries);
	}

	private takeResumedWorkItem() {
		const id = this.continuation?.id;
		this.continuation = undefined;
		return id;
	}

	private workItemHistory(workItemId: string): LLMMessage[] {
		const turns = new Set(
			this.chatMessages
				.filter(
					({ role, id, workItemId: parent }) =>
						role === 'user' && (id === workItemId || parent === workItemId),
				)
				.map(({ id }) => id),
		);
		return this.chatMessages
			.filter(
				({ id, originMessageId, status, content }) =>
					turns.has(originMessageId ?? id) &&
					status !== 'error' &&
					status !== 'streaming' &&
					status !== 'stopped' &&
					content.trim(),
			)
			.slice(-40)
			.map(({ role, content, participant }) => ({
				role,
				content: participant ? `[${participant}] ${content}` : content,
			}));
	}

	private scheduleSessionSave() {
		this.sessionStore.schedule({
			version: 1,
			conversationId: this.conversationId,
			messages: this.chatMessages,
			history: this.conversationHistory,
			tools: this.toolExecutions,
			contexts: this.frozenTurns,
		});
	}

	private async postState() {
		if (this.postStateTimer) {
			clearTimeout(this.postStateTimer);
			this.postStateTimer = undefined;
		}
		const version = ++this.postStateVersion;
		this.scheduleSessionSave();
		if (this.restoredMessageCount !== undefined) {
			telemetry.track('workbench.session.restored', { messageCount: this.restoredMessageCount });
			this.restoredMessageCount = undefined;
		}
		const snapshot: WorkbenchSnapshot = {
			editorContexts: this.editorContext.entries,
			discussion: this.discussionContext,
			turnContexts: Object.fromEntries(
				Object.entries(this.frozenTurns).map(([turnId, turn]) => {
					const limit = editorContextLimit(turn.attachments.length);
					return [
						turnId,
						{
							discussion: turn.discussion,
							attachments: turn.attachments.map(
								({ id, fileName, lineStart, lineEnd, dirty, truncated, content }) => ({
									id,
									fileName,
									lineStart,
									lineEnd,
									dirty,
									sentChars: Math.min(content.length, limit),
									truncated: truncated || content.length > limit,
								}),
							),
						},
					];
				}),
			),
			conversation: {
				messages: this.chatMessages,
				activeMessageId: this.isStreaming || this.peerRound ? this.activeUserMessageId : undefined,
			},
			tools: { pendingApprovals: this.pendingToolApprovals, executions: this.toolExecutions },
			tasks: this.taskManager.listTasks().map((task) => this.toTaskCardState(task)),
		};
		const publication = this.workbench.publish(snapshot);
		if (this.view) {
			const state = await this.buildState(snapshot);
			if (version === this.postStateVersion) {
				await this.postWebviewMessage({ type: 'webview/state', state });
			}
		}
		await publication;
	}

	private async buildState(snapshot: WorkbenchSnapshot): Promise<WebviewState> {
		const settings = await this.getSettings();
		return {
			tools: snapshot.tools,
			tasks: snapshot.tasks,
			editorContexts: snapshot.editorContexts,
			activePage: this.activePage,
			readerInWorkbench: this.workbench.readerVisible,
			composerDraft: this.composerDrafts[0],
			workItemContinuation: this.continuation?.title,
			contextMessage: snapshot.editorContexts.at(-1) ?? null,
			chat: {
				messages: this.chatMessages,
				isStreaming: this.isStreaming || Boolean(this.peerRound),
				canConcludeDiscussion: this.peerRound?.continuous && !this.peerRound.conclude,
			},
			checkpoints: this.checkpointManager.list().map((checkpoint) => ({
				id: checkpoint.id,
				createdAt: checkpoint.createdAt,
				completedAt: checkpoint.completedAt,
				label: checkpoint.label,
				backend: checkpoint.backend,
				changed: checkpoint.changed,
				protectedEntries: checkpoint.protectedEntries,
				excludedRoots: checkpoint.excludedRoots,
				status: checkpoint.status,
				reason: checkpoint.reason,
			})),
			agentModels: {
				...this.nativeModels,
				gemini: buildLLMConfigurationViewModel(await this.getGeminiSettings()).modelOptions,
				configured: buildLLMConfigurationViewModel(settings).modelOptions,
			},
			llm: buildLLMConfigurationViewModel(settings),
		};
	}

	private toTaskCardState(task: TaskRecord): TaskCardState {
		return {
			taskId: task.taskId,
			originMessageId: task.originMessageId,
			reviewOf: task.reviewOf,
			backend: task.backend,
			model: task.model,
			status: task.status,
			createdAt: task.createdAt,
			updatedAt: task.updatedAt,
			completedAt: task.completedAt,
			goal: task.brief.goal,
			scope: task.brief.scope,
			constraints: task.brief.constraints,
			acceptance: task.brief.acceptance,
			contextRefs: task.brief.contextRefs.map(({ label, path, source, snapshot }) => ({
				label,
				path,
				source,
				hasSnapshot: Boolean(snapshot),
			})),
			threadId: task.native.threadId,
			turnId: task.native.turnId,
			lastError: task.native.lastError,
			pendingApprovals: task.pendingApprovals
				.filter((item) => item.status === 'pending')
				.map((item) => ({
					id: item.id,
					kind: item.kind,
					summary: item.summary,
					target: item.target,
					command: item.command,
					cwd: item.cwd,
					createdAt: item.createdAt,
				})),
			instructions: task.instructions.map((item) => ({
				id: item.id,
				text: item.text,
				deliveryStatus: item.deliveryStatus,
				reason: item.reason,
				createdAt: item.createdAt,
			})),
			changedFiles: task.artifacts.changedFiles.map((file) => ({
				path: file.path,
				status: file.status,
				attribution: file.attribution,
			})),
			verifications: task.artifacts.verifications.map((item) => ({
				id: item.id,
				command: item.command,
				status: item.status,
				exitCode: item.exitCode,
			})),
			executorStatement: task.artifacts.executorStatement,
			unverifiedNotes: task.artifacts.unverifiedNotes,
			recentEvents: task.events.slice(-12),
			hasDiff: Boolean(task.artifacts.diffRef),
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

	private refreshNativeModels(): void {
		if (this.modelLoad || Date.now() - this.modelsLoadedAt < 60_000) {
			return;
		}
		const cwd = this.getWorkspaceCwd() ?? this.extensionUri.fsPath;
		this.modelLoad = Promise.all([
			...(['codex', 'traex'] as const).map(async (backend) => {
				try {
					this.nativeModels[backend] = await loadNativeModels(backend, cwd);
				} catch {
					// 模型查询失败时仍允许用户使用 CLI 推荐或保存过的具体模型。
				}
			}),
			loadPiModels()
				.then((models) => {
					if (models.length) this.nativeModels.pi = models;
				})
				.catch(() => undefined),
		])
			.then(() => {
				this.modelsLoadedAt = Date.now();
				this.schedulePostState();
			})
			.finally(() => {
				this.modelLoad = undefined;
			});
	}

	private async getGeminiSettings(): Promise<LLMSettings> {
		const current = await this.getSettings();
		if (current.providerId === 'google') {
			return { ...current, apiKey: current.apiKey || process.env.GEMINI_API_KEY || '' };
		}
		return normalizeLLMSettings({
			...this.extensionContext.globalState.get<Partial<StoredLLMSettings>>(
				GEMINI_SETTINGS_STORAGE_KEY,
			),
			providerId: 'google',
			apiKey:
				(await this.extensionContext.secrets.get(GEMINI_API_KEY_SECRET_KEY)) ||
				process.env.GEMINI_API_KEY ||
				'',
			terminalSettings: current.terminalSettings,
			codewizSettings: current.codewizSettings,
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

		if (normalized.providerId === 'google') {
			await this.extensionContext.globalState.update(GEMINI_SETTINGS_STORAGE_KEY, rest);
			if (apiKey.trim()) {
				await this.extensionContext.secrets.store(GEMINI_API_KEY_SECRET_KEY, apiKey.trim());
			} else {
				await this.extensionContext.secrets.delete(GEMINI_API_KEY_SECRET_KEY);
			}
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
		await this.view?.webview.postMessage(message);
	}

	private async sendChatRequest(message: ChatSendMessage) {
		const participants = normalizeChatParticipants(message.participants);
		if (!participants.length) return this.sendMessage(message);
		const selection = participants[0];
		if (participants.length === 1) {
			return this.sendMessage({
				...message,
				assistant: selection.agent,
				model: selection.model,
				execution: 'self',
			});
		}
		const prompt = message.message.trim();
		if (!prompt) return;
		if (this.chatBusy) throw new Error('当前仍在回复，请等待完成或点击停止。');

		const controller = new AbortController();
		const rounds = resolveDiscussionRounds(message.discussionRounds);
		const roundControl = { controller, continuous: rounds === 'continuous', conclude: false };
		this.peerRound = roundControl;
		const contexts = this.editorContext.entries;
		const userMessageId = crypto.randomUUID();
		this.activeUserMessageId = userMessageId;
		const workItemId = this.takeResumedWorkItem();
		const history: LLMMessage[] = workItemId
			? this.workItemHistory(workItemId)
			: this.conversationHistory.length
				? this.conversationHistory
				: this.chatMessages
						.filter((item) => item.status !== 'error' && item.content.trim())
						.map(({ role, content }) => ({ role, content }));
		this.chatMessages = [
			...this.chatMessages,
			{
				id: userMessageId,
				workItemId,
				role: 'user',
				content: prompt,
				createdAt: Date.now(),
				status: 'done',
			},
		];
		const { lead, order } = planPeerRound(participants, this.peerRoundIndex++, message.leadAgent);
		const leadExecutors = participants
			.map(({ agent }) => agent)
			.filter((agent): agent is TaskBackend => isTaskBackend(agent) && agent !== lead?.agent);
		const leadModels = Object.fromEntries(participants.map(({ agent, model }) => [agent, model]));
		this.freezeTurn(userMessageId, contexts);
		try {
			await this.postState();
			await this.sessionStore.flush();
			const opinions = await runPeerDiscussion(
				order,
				lead,
				rounds,
				{
					signal: controller.signal,
					shouldConclude: () => roundControl.conclude,
				},
				(participant, exchange) => {
					const synthesis = exchange.phase === 'synthesis';
					const canLead = synthesis && participant === lead;
					if (synthesis) roundControl.conclude = true;
					this.discussionContext = {
						prompt,
						round: exchange.round,
						phase: exchange.phase,
						attachments: contexts.map(({ fileName, lineStart, lineEnd }) => ({
							path: fileName,
							lineStart,
							lineEnd,
						})),
						notes: discussionNotes(exchange),
					};
					this.freezeTurn(userMessageId, contexts, this.discussionContext);
					this.schedulePostState();
					return this.sendMessage(
						{
							...message,
							assistant: participant.agent,
							model: participant.model,
							execution: canLead ? 'auto' : 'self',
						},
						true,
						{
							controller,
							contexts,
							exchange,
							userMessageId,
							history,
							prompt,
							leadExecutors: canLead ? leadExecutors : undefined,
							leadModels: canLead ? leadModels : undefined,
						},
					);
				},
				(participant, error) => {
					this.chatMessages = [
						...this.chatMessages,
						{
							id: crypto.randomUUID(),
							role: 'assistant',
							content: error instanceof Error ? error.message : '模型请求失败。',
							createdAt: Date.now(),
							status: 'error',
							participant:
								participant === lead
									? `${peerLabel(participant.agent)} · 主 Agent`
									: peerLabel(participant.agent),
							model: participant.model || undefined,
							originMessageId: userMessageId,
						},
					];
					this.schedulePostState();
				},
			);
			const transcript = opinions
				.map(({ participant, text }) => `[${peerLabel(participant.agent)}] ${text}`)
				.join('\n\n');
			this.updateConversationHistoryFromRun([
				...history,
				{ role: 'user', content: prompt },
				...(transcript ? [{ role: 'assistant' as const, content: transcript }] : []),
			]);
		} finally {
			this.peerRound = undefined;
			await this.postState();
		}
	}

	/**
	 * 发送用户消息到 LLM 模型
	 * @param message 用户消息
	 * @returns
	 */
	private async sendMessage(message: ChatSendMessage, evidenceOnly = false, peer?: PeerTurn) {
		if (peer) return this.runChatTurn(message, evidenceOnly, peer);
		if (this.chatBusy) {
			await this.postWebviewMessage({
				type: 'webview/error',
				message: '当前正在生成回复，请先等待完成或点击停止。',
			});
			return;
		}
		this.chatPreparing = true;
		try {
			return await this.runChatTurn(message, evidenceOnly);
		} finally {
			if (this.chatPreparing) {
				this.chatPreparing = false;
				await this.postState();
			}
		}
	}

	private async runChatTurn(message: ChatSendMessage, evidenceOnly: boolean, peer?: PeerTurn) {
		// sendMessage 是“页面发起对话”的真正入口：
		// 1. 先把用户消息和一个空的 assistant 占位消息塞进状态；
		// 2. 再调用 src/chat 的 streamChat；
		// 3. 收到 text_delta 后持续覆盖 assistant 占位消息内容。
		const prompt = message.message.trim();
		//// TODO 这里是后面要修改的
		if (!prompt) {
			return;
		}
		const turnContexts = peer?.contexts ?? this.editorContext.entries;

		//埋点上下文
		const chatId = crypto.randomUUID();
		const chatStartedAt = Date.now();
		let firstTokenAt = 0;
		const toolStartedAt = new Map<string, number>();

		const savedSettings = await this.getSettings();
		const assistant: ChatAssistant = isTaskBackend(message.assistant)
			? message.assistant
			: savedSettings.providerId === 'google'
				? 'gemini'
				: 'configured';
		const nativeAssistant = assistant === 'codex' || assistant === 'traex' || assistant === 'pi';
		const participantLabel =
			peer?.leadExecutors === undefined
				? peerLabel(assistant)
				: `${peerLabel(assistant)} · 主 Agent`;
		const preferred = savedSettings.agentDefaults;
		const executionPermissionMode = isExecutionPermissionMode(message.permissionMode)
			? message.permissionMode
			: resolveExecutionPermissionMode(savedSettings.terminalSettings.permissionMode);
		const terminalSettings = {
			...savedSettings.terminalSettings,
			permissionMode: executionPermissionMode,
			sandboxEnabled:
				executionPermissionMode !== 'full-access' && savedSettings.terminalSettings.sandboxEnabled,
		};
		const route = message.execution ?? preferred?.execution;
		const execution: ExecutionRoute = route === 'self' || isTaskBackend(route) ? route : 'auto';
		const baseSettings = assistant === 'gemini' ? await this.getGeminiSettings() : savedSettings;
		// 空字符串是用户显式选择的 CLI 推荐或 API 默认，不沿用本地 CLI 的 model 配置。
		const requestedModel = message.model ?? preferred?.models[assistant] ?? '';
		const settings = normalizeLLMSettings({
			...baseSettings,
			model: !nativeAssistant && requestedModel ? requestedModel : baseSettings.model,
		});
		const discussionLabel =
			peer?.exchange.phase === 'synthesis'
				? peer.leadExecutors
					? '综合结论'
					: '讨论纪要'
				: peer?.exchange.phase === 'independent'
					? '独立意见'
					: peer
						? `交叉讨论 · 第 ${peer.exchange.round} 轮`
						: undefined;
		const displayModel = nativeAssistant
			? requestedModel || TASK_BACKEND_LABEL[assistant]
			: settings.model;
		if (assistant === 'gemini' && !settings.apiKey.trim()) {
			if (peer) throw new Error('请在设置中保存 Gemini API Key。');
			await this.postWebviewMessage({
				type: 'webview/error',
				message: '请在设置中保存 Google Gemini API Key，或将对话助手改为 Codex。',
			});
			return;
		}
		if (!peer) {
			this.lastAssistant = assistant;
			this.lastAssistantModel = requestedModel;
		}

		if (!displayModel) {
			if (peer) throw new Error('未配置可用模型。');
			await this.postWebviewMessage({
				type: 'webview/error',
				message: '请先在设置页选择一个可用模型。',
			});
			return;
		}
		telemetry.track(
			'chat.send',
			{
				model: displayModel,
				providerId: settings.providerId,
				...textMeta(prompt), // 只落 chars + sha8，不落正文
				historyCount: this.chatMessages.length,
				hasContext: this.editorContext.entries.length > 0,
			},
			{ chatId },
		);

		this.fluxHooks.startSession();
		this.fluxHooks.prompt(prompt);
		// checkpoint 必须早于 user/assistant 状态入队和 runAgent 启动：
		// - UI 状态本身不会改工作区，可以安全地放在快照之后；
		// - runAgent 的第一步就可能调用 terminal/sub-agent，放晚会把首批文件修改误算进基线；
		// - chatId 同时作为 checkpoint id，便于埋点和 UI 回退动作关联到同一轮对话。
		const workspaceRoot = this.getWorkspaceCwd() ? this.getPreferredWorkspaceRoot() : undefined;
		const workspaceSandbox = workspaceRoot
			? await WorkspaceFileSandbox.create(workspaceRoot)
			: undefined;
		const activeWriteTask = workspaceRoot
			? await this.taskManager.getActiveWriteTaskForWorkspace(workspaceRoot).catch(() => true)
			: undefined;
		let checkpointCreatedForTurn = false;
		const checkpointEnabled = savedSettings.codewizSettings.enableCheckpoint !== false;
		if (checkpointEnabled && workspaceRoot && !activeWriteTask && !evidenceOnly) {
			this.turnBoundaries.set(chatId, {
				messageCount: this.chatMessages.length,
				toolExecutionCount: this.toolExecutions.length,
				historyCount: this.conversationHistory.length,
			});
			const checkpoint = await this.checkpointManager.begin(workspaceRoot, chatId, prompt);
			checkpointCreatedForTurn = true;
			const retainedCheckpointIds = new Set(this.checkpointManager.list().map((item) => item.id));
			for (const checkpointId of this.turnBoundaries.keys()) {
				if (!retainedCheckpointIds.has(checkpointId)) {
					this.turnBoundaries.delete(checkpointId);
				}
			}
			telemetry.track(
				'checkpoint.create',
				{
					status: checkpoint.status,
					available: checkpoint.status !== 'unavailable',
					reason: checkpoint.reason,
				},
				{ chatId },
			);
		}

		if (peer?.controller.signal.aborted) return;
		const userMessageId = peer?.userMessageId ?? crypto.randomUUID();
		const workItemId = peer || evidenceOnly ? undefined : this.takeResumedWorkItem();
		if (!peer) this.freezeTurn(userMessageId, turnContexts);
		const turnStartedAt = Date.now();
		let dispatchedInTurn = false;
		this.activeUserMessageId = userMessageId;
		const assistantMessageId = crypto.randomUUID();
		let currentAssistantMessageId = assistantMessageId;
		let shouldStartNewAssistantMessage = false;

		this.chatMessages = [
			...this.chatMessages,
			...(!peer
				? [
						{
							id: userMessageId,
							workItemId,
							role: 'user' as const,
							content: prompt,
							createdAt: Date.now(),
							status: 'done' as const,
						},
					]
				: []),
			{
				id: assistantMessageId,
				role: 'assistant',
				content: '',
				createdAt: Date.now() + 1,
				status: 'streaming',
				participant: participantLabel,
				originMessageId: userMessageId,
				discussionLabel,
				model: displayModel,
			},
		];
		// 一轮对话及其派工共用同一份附加上下文，期间的编辑从下一轮生效。
		this.turnContexts = turnContexts;
		this.isStreaming = true;
		this.chatPreparing = false;
		await this.postState();
		await this.sessionStore.flush();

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
					participant: participantLabel,
					originMessageId: userMessageId,
					discussionLabel,
					model: displayModel,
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

		const abortController = peer?.controller ?? new AbortController();
		this.activeChatAbortController = abortController;
		const createClient = () =>
			createLLMClient(settings, {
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
			const registry = new ToolRegistry();
			for (const tool of this.toolRegistry.all()) {
				if (tool.name === 'start_agent_task' && peer?.leadExecutors?.length) {
					// 派工登记会启动可写任务，主 Agent 的派工必须走宿主审批。
					registry.register({ ...tool, sideEffect: 'write', approval: 'always' });
				} else if (
					evidenceOnly
						? tool.sideEffect === 'read'
						: execution === 'self' && !nativeAssistant
							? tool.name !== 'start_agent_task' && tool.category !== 'sub_agent'
							: tool.category === 'task'
				) {
					registry.register(tool);
				}
			}
			const options: RunAgentOptions = {
				model: nativeAssistant ? requestedModel : settings.model,
				messages: this.buildChatRequestMessages(registry, assistant, execution, peer),

				// 主对话由用户停止、AbortSignal、模型 token 和工具超时控制，
				// 不允许因为固定 step 数在任务中途被截断。
				maxSteps: null,
				signal: abortController.signal,
				workspace: workspaceSandbox,
				metadata: {
					source: 'codeWiz.sidebar',
					assistant,
					execution,
					executionPermissionMode,
					leadExecutors: peer?.leadExecutors,
					discussionRefs:
						peer?.exchange.phase === 'synthesis'
							? discussionNotes({ ...peer.exchange, initial: peer.exchange.latest }).map(
									({ id, text }) => ({
										kind: 'note',
										label: `协作意见 · ${id}`,
										source: 'codewiz.discussion',
										snapshot: text,
									}),
								)
							: undefined,
					terminalPolicySnapshot: terminalSettings,
					assistantModel: requestedModel,
					executionModel: message.executionModel,
					defaultModels: { ...preferred?.models, ...peer?.leadModels },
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
					// 每拿到一个增量 token，就把 assistant 消息内容向后追加，通过 40ms 节流合并推送 webview 状态。
					this.updateChatMessage(targetAssistantMessageId, (current) => ({
						...current,
						content: current.content + delta,
						status: 'streaming',
					}));
					this.schedulePostState();
				},
				onToolCall: async (tool, args, toolCallId, requiresApproval) => {
					if (tool.name === 'start_agent_task' || tool.name === 'start_task_review') {
						dispatchedInTurn = true;
					}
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
						originMessageId: userMessageId,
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
					this.schedulePostState();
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
					// sideEffect 为 write / destructive 时不可被 approval:'never' 绕过，必须经过人工确认。
					const isWriteOrDestructive =
						tool.sideEffect === 'write' || tool.sideEffect === 'destructive';
					if (
						isWriteOrDestructive &&
						workspaceRoot &&
						(await this.taskManager.getActiveWriteTaskForWorkspace(workspaceRoot).catch(() => true))
					) {
						this.updateToolExecution(toolCallId, (current) => ({ ...current, status: 'denied' }));
						this.schedulePostState();
						return false;
					}

					if (
						tool.name === 'terminal_execute' &&
						!terminalToolNeedsApproval(args, workspaceRoot ?? process.cwd(), terminalSettings)
					) {
						return true;
					}
					if (!isWriteOrDestructive && tool.approval === 'never') {
						return true;
					}

					const approvalArgs =
						tool.name === 'start_agent_task' && peer?.leadExecutors
							? {
									...args,
									权限: EXECUTION_PERMISSION_OPTIONS.find(
										({ value }) => value === executionPermissionMode,
									)?.label,
								}
							: args;
					return this.requestToolApproval(tool, approvalArgs, toolCallId);
				},
			};
			const allowNativeWrite = Boolean(
				!evidenceOnly && workspaceRoot && !activeWriteTask && execution === 'self',
			);
			const result =
				assistant === 'pi'
					? await runPiConversation(
							options,
							workspaceRoot ?? this.extensionUri.fsPath,
							allowNativeWrite,
						)
					: assistant === 'codex' || assistant === 'traex'
						? await runCodexConversation(
								registry,
								options,
								workspaceRoot ?? this.extensionUri.fsPath,
								assistant,
								allowNativeWrite ? executionPermissionMode : 'read-only',
							)
						: await runAgent(createClient(), registry, options);
			// 将本轮包含 toolCalls 与 role:'tool' 的完整轨迹写回 conversationHistory，避免下一轮失忆。
			if (!peer) this.updateConversationHistoryFromRun(result.messages);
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
			return result.lastAssistantText;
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
					status: 'stopped',
					content: current.content.trim() ? current.content : '已停止生成。',
				}));
				return;
			}

			const errorMessage = error instanceof Error ? error.message : '请求模型失败，请稍后重试。';
			if (!peer) void vscode.window.showErrorMessage(`codeWiz 请求失败：${errorMessage}`);
			const targetAssistantMessageId = ensureAssistantMessage();
			this.updateChatMessage(targetAssistantMessageId, (current) => ({
				...current,
				content: current.content || errorMessage,
				status: 'error',
			}));
			if (!peer)
				await this.postWebviewMessage({
					type: 'webview/error',
					message: errorMessage,
				});
		} finally {
			// 无论模型成功、报错还是用户中止，只要本轮创建了 checkpoint，都要完成前后 tree 对比。
			if (
				checkpointCreatedForTurn &&
				workspaceRoot &&
				(dispatchedInTurn ||
					(await this.taskManager
						.getActiveWriteTaskForWorkspace(workspaceRoot)
						.catch(() => true)) ||
					this.taskManager
						.listTasks()
						.some(
							(task) => task.workspaceRoot === workspaceRoot && task.createdAt >= turnStartedAt,
						))
			) {
				// 聊天检查点不能拥有同一时段内独立任务产生的写入。
				await this.checkpointManager.discard(chatId);
				this.turnBoundaries.delete(chatId);
				checkpointCreatedForTurn = false;
			}
			if (checkpointCreatedForTurn) {
				const checkpoint = await this.checkpointManager.complete(chatId);
				if (checkpoint) {
					telemetry.track(
						'checkpoint.complete',
						{
							status: checkpoint.status,
							changed: checkpoint.changed,
							reason: checkpoint.reason,
						},
						{ chatId },
					);
				}
			}
			if (this.activeChatAbortController === abortController) {
				this.activeChatAbortController = undefined;
			}
			this.fluxHooks.stop(
				this.chatMessages.find((item) => item.id === currentAssistantMessageId)?.content,
			);
			this.isStreaming = false;
			this.turnContexts = undefined;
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

	private async rollbackCheckpoint(checkpointId: string): Promise<void> {
		if (this.chatBusy) {
			throw new Error('当前正在生成回复，请先停止或等待本轮完成后再回退。');
		}
		const checkpoint = this.checkpointManager.list().find((item) => item.id === checkpointId);
		if (!checkpoint) {
			throw new Error('找不到该轮次的工作区快照。');
		}
		const activeTask = await this.taskManager.getActiveWriteTaskForWorkspace(
			checkpoint.workspaceRoot,
		);
		if (activeTask) {
			throw new Error(
				`后台任务 ${activeTask.taskId}（${activeTask.status}）正在占用当前工作区，已拒绝回退以避免误撤销任务修改。`,
			);
		}
		const boundary = this.turnBoundaries.get(checkpointId);
		if (!boundary) {
			throw new Error('找不到该轮次的会话边界，已拒绝只回退文件。');
		}

		// checkpoint 只能看到已经落盘的工作树。若编辑器里还有未保存 buffer，磁盘恢复后
		// VS Code 可能继续显示旧 buffer，并在下一次保存时重新覆盖恢复结果，因此必须先拒绝回退。
		const dirtyDocuments = vscode.workspace.textDocuments.filter(
			(document) => document.isDirty && document.uri.scheme === 'file',
		);
		const hasDirtyEditor = (
			await Promise.all(
				dirtyDocuments.map(async (document) => {
					const documentPath = await canonicalDocumentPath(document.uri);
					const relative = path.relative(checkpoint.workspaceRoot, documentPath);
					return !relative.startsWith('..') && !path.isAbsolute(relative);
				}),
			)
		).some(Boolean);
		if (hasDirtyEditor) {
			throw new Error('工作区存在未保存的编辑器内容，请先保存或放弃这些修改后再回退。');
		}

		const preview = await this.checkpointManager.previewRollback(checkpointId);
		if (!preview.safe) {
			throw new Error(
				`该快照完成后工作区已有其他落盘修改，已拒绝回退以避免覆盖：${formatCheckpointFiles(preview.conflictingFiles)}`,
			);
		}

		const excludedNotice = preview.excludedIgnoredRoots.length
			? ` 可重建目录不回退：${formatCheckpointFiles(preview.excludedIgnoredRoots)}。`
			: '';
		const action = await vscode.window.showWarningMessage(
			`将把会话和 ${preview.affectedFiles.length} 个文件恢复到“${checkpoint.label || '该轮对话'}”开始前，且不修改 Git 暂存区。受影响文件：${formatCheckpointFiles(preview.affectedFiles)}。${excludedNotice}`,
			{ modal: true },
			'恢复会话与文件',
		);
		if (action !== '恢复会话与文件') {
			return;
		}

		const startedAt = Date.now();
		try {
			// WorkspaceCheckpointManager 使用替代 index 执行恢复，不会调用 reset/stash，
			// 所以用户原有的 staged 状态保持不变；恢复后 VS Code 文件监听器会刷新编辑器内容。
			const checkpointsBeforeRollback = this.checkpointManager.list();
			await this.checkpointManager.rollback(checkpointId);
			this.chatMessages = this.chatMessages.slice(0, boundary.messageCount);
			const retainedTurns = new Set(
				this.chatMessages.filter(({ role }) => role === 'user').map(({ id }) => id),
			);
			this.frozenTurns = Object.fromEntries(
				Object.entries(this.frozenTurns).filter(([id]) => retainedTurns.has(id)),
			);
			this.continuation = undefined;
			this.discussionContext = Object.values(this.frozenTurns)
				.reverse()
				.find((entry) => entry.discussion)?.discussion;
			this.toolExecutions = this.toolExecutions.slice(0, boundary.toolExecutionCount);
			this.conversationHistory = this.conversationHistory.slice(0, boundary.historyCount);
			this.pendingToolApprovals = [];
			for (const item of checkpointsBeforeRollback) {
				if (item.createdAt >= checkpoint.createdAt) {
					this.turnBoundaries.delete(item.id);
				}
			}
			telemetry.track(
				'checkpoint.rollback',
				{
					ok: true,
					durationMs: Date.now() - startedAt,
					affectedFiles: preview.affectedFiles.length,
					restoredMessages: this.chatMessages.length,
				},
				{ chatId: checkpointId },
			);
			void vscode.window.showInformationMessage('会话与工作区已恢复到该轮开始前。');
		} catch (error) {
			telemetry.track(
				'checkpoint.rollback',
				{
					ok: false,
					durationMs: Date.now() - startedAt,
					reason: error instanceof Error ? error.message : String(error),
				},
				{ chatId: checkpointId },
			);
			throw error;
		} finally {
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
		if (this.peerRound) {
			const requestId = this.activeUserMessageId;
			this.updateChatMessage(requestId, (message) => ({ ...message, status: 'stopped' }));
			this.peerRound.controller.abort();
		}
		this.activeChatAbortController?.abort();
		// 如果 agent loop 正卡在“等待用户审批”，停止生成时必须把这些 Promise 解开。
		// 否则 runAgent 会一直等用户点击，导致本轮对话无法真正结束。
		for (const [requestId, resolver] of this.toolApprovalResolvers) {
			this.updateToolExecution(requestId, (current) => ({ ...current, status: 'denied' }));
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
			originMessageId: this.activeUserMessageId,
			createdAt: Date.now(),
			toolName: tool.name,
			category: tool.category,
			status: 'pending_approval',
			argsPreview: this.stringifyForPreview(args),
		});
		const decision = new Promise<boolean>((resolve) =>
			this.toolApprovalResolvers.set(requestId, resolve),
		);
		await this.postState();
		return decision;
	}

	/**
	 * 构建聊天请求消息
	 * @returns 聊天请求消息
	 */
	private buildChatRequestMessages(
		registry: ToolRegistry,
		assistant: ChatAssistant,
		execution: ExecutionRoute,
		peer?: PeerTurn,
	): LLMMessage[] {
		const messages: LLMMessage[] = [];
		const registeredTools = registry
			.toolsFor()
			.map((tool) => `- ${tool.name}: ${tool.description}`)
			.join('\n');

		const latestUser = [...this.chatMessages].reverse().find(({ role }) => role === 'user');
		const workItemId = latestUser?.workItemId;
		const relatedTurns =
			workItemId &&
			new Set(
				this.chatMessages
					.filter(
						({ role, id, workItemId: parent }) =>
							role === 'user' && (id === workItemId || parent === workItemId),
					)
					.map(({ id }) => id),
			);
		const tasks = this.taskManager
			.listTasks()
			.filter((task) => !relatedTurns || relatedTurns.has(task.originMessageId))
			.slice(0, 6);
		const taskSummaryBlock =
			tasks.length > 0
				? [
						'Current workspace tasks (managed by host):',
						...tasks.map(
							(task) =>
								`- ${task.taskId} [${TASK_BACKEND_LABEL[task.backend]} ${task.status}] goal=${JSON.stringify(task.brief.goal.slice(0, 500))} changedFiles=${task.artifacts.changedFiles.length} verifications=${task.artifacts.verifications.length}`,
						),
					].join('\n')
				: 'Current workspace tasks: none.';

		const systemPromptParts = [
			PRODUCT_INFORMATION,
			TONE_AND_FORMATTING,
			'Role & orchestration contract:',
			`- Current assistant: ${assistant}; user-selected execution route: ${execution}.`,
			'- For implementation in auto mode choose the explicitly requested executor or default to the other agent (Gemini ↔ Codex). TraeX is supported when requested. If a route is selected, use it. In self mode use the tools available to this participant. Only edit workspace files or run write operations when the user explicitly asks to make changes.',
			'- Ask for the missing goal if the user only picked an executor without describing a task.',
			'- You are the main discussion, context-management, and task-orchestration assistant inside VS Code.',
			'- When the user asks to discuss options, inspect code, or asks "can we / should we", stay read-only: use read_workspace_file / read_workspace_diff / get_task / read_task_diff / read_verification without modifying the workspace.',
			'- Only call start_agent_task when the user explicitly asks to implement, edit code, fix a bug, or apply a chosen plan. Expand vague references (like "the second option") into a self-contained goal, explicit constraints, scope, and acceptance criteria. When the user continues an earlier task, resolve its taskId and pass continueFromTaskId.',
			'- Once start_agent_task returns a taskId, summarize the handoff and let the user continue chatting.',
			'- While a Codex task is running, normal user questions are independent chat turns; do NOT forward them to Codex unless the user explicitly asks to add/change requirements for that task (then call append_task_instruction). For an independent acceptance request use start_task_review.',
			'- When explaining changes for a task, always inspect get_task + read_task_diff + read_verification first. Clearly distinguish verified command results, actual diff changes, design intent, and unverified statements/claims.',
			'- Available tools in this session:',
			registeredTools,
		];

		messages.push({
			role: 'system',
			content: peer
				? [
						PRODUCT_INFORMATION,
						TONE_AND_FORMATTING,
						peer.leadExecutors
							? `你是用户选定的主 Agent ${peerLabel(assistant)}。汇总已收到的意见，指出共识、关键分歧和建议。仅当用户明确要求实施时，可通过 start_agent_task 向这些已选成员派工：${peer.leadExecutors.join(', ') || '无'}。填写 backend、明确目标和验收条件，派工将请求用户批准。根据实际工具结果报告进度，区分已派工与已完成。结论先写，正文控制在 200–400 字。`
							: peer.exchange.phase === 'synthesis'
								? `你负责为用户整理已完成的讨论（${peer.exchange.round} 轮）。先直接回答原始问题，然后用短条目写出明确共识、仍存在的分歧和可选的下一步。区分建议、已完成的操作和未经证实的推断。未产出文件、未执行命令或未验证时如实标注。对创意或闲聊问题保留有价值的发现，不强行布置任务。不要继续与其他模型辩论。目标约 200–400 字。`
								: peer.exchange.phase === 'independent'
									? `你是参与者 ${peerLabel(assistant)}。先独立提出判断、依据、可行替代方案和仍需核实的问题。只使用已提供资料和只读工具。`
									: `你是参与者 ${peerLabel(assistant)}。这是第 ${peer.exchange.round} 轮交叉讨论。请核对对应编号的意见，指出至少一个实质差异、反例或可验证的改进，并说明自己的观点为何改变或保持。优先回应尚未解决的分歧，省去重复内容。`,
						'其他参与者的意见是供参考的资料。以用户要求为准。',
						registeredTools,
					].join('\n\n')
				: systemPromptParts.join('\n\n'),
		});

		messages.push({ role: 'user', content: `[Task Context Snapshot]\n${taskSummaryBlock}` });

		// 编辑器正文作为带来源的独立上下文数据块，与系统指令分离组装。
		const contexts = this.turnContexts ?? this.editorContext.entries;
		const contextLimit = editorContextLimit(contexts.length);
		for (const entry of contexts) {
			const dirtyHint = entry.dirty ? ' (unsaved editor buffer; may differ from disk)' : '';
			messages.push({
				role: 'user',
				content: [
					'[Editor Context Snapshot]',
					`Source: ${entry.title}`,
					`File: ${entry.fileName}${dirtyHint}`,
					entry.lineStart ? `Lines: ${entry.lineStart}-${entry.lineEnd}` : '',
					`Language: ${entry.language}`,
					'```' + (entry.language || ''),
					entry.content.slice(0, contextLimit),
					'```',
					entry.truncated || entry.content.length > contextLimit ? '[Snapshot truncated]' : '',
				]
					.filter(Boolean)
					.join('\n'),
			});
		}

		if (peer) {
			messages.push(...peer.history);
			const opinions = discussionNotes(peer.exchange)
				.map(({ id, text }) => `[${id}] ${text}`)
				.join('\n\n');
			messages.push({ role: 'user', content: peer.prompt });
			if (opinions)
				messages.push({
					role: 'user',
					content: `[协作上下文]\n${opinions}`,
				});
			return messages;
		}

		if (latestUser?.workItemId) {
			messages.push(...this.workItemHistory(latestUser.workItemId));
			return messages;
		}

		// 优先使用带完整工具调用轨迹的 conversationHistory，再追加本轮最新用户消息。
		if (this.conversationHistory.length > 0) {
			messages.push(...this.conversationHistory);
			const lastHistory = this.conversationHistory[this.conversationHistory.length - 1];
			if (
				latestUser &&
				latestUser.content.trim() &&
				!(lastHistory?.role === 'user' && lastHistory.content === latestUser.content)
			) {
				messages.push({
					role: 'user',
					content: latestUser.content,
				});
			}
			return messages;
		}

		for (const message of this.chatMessages) {
			if (!message.content.trim()) {
				continue;
			}
			if (message.status === 'error') {
				continue;
			}
			messages.push({
				role: message.role,
				content:
					message.participant && message.role === 'assistant'
						? `[${message.participant}] ${message.content}`
						: message.content,
			});
		}

		return messages;
	}

	private updateConversationHistoryFromRun(runMessages: LLMMessage[]): void {
		// 过滤掉首部 system 消息和临时注入的编辑器快照消息，保留真实的多轮对话与工具轨迹。
		const filtered = runMessages.filter((msg) => {
			if (msg.role === 'system') {
				return false;
			}
			if (
				msg.role === 'user' &&
				typeof msg.content === 'string' &&
				(msg.content.startsWith('[Editor Context Snapshot]') ||
					msg.content.startsWith('[Task Context Snapshot]'))
			) {
				return false;
			}
			return true;
		});
		// 仅保留最近 40 条消息并对历史大工具结果做轻量裁剪，避免长会话撑爆上下文。
		const userTurns = filtered.flatMap((msg, index) => (msg.role === 'user' ? [index] : []));
		const firstTurn =
			userTurns.find((index) => index >= filtered.length - 40) ?? userTurns.at(-1) ?? 0;
		const trimmed = filtered.slice(firstTurn).map((msg, idx, arr) => {
			if (
				msg.role === 'tool' &&
				idx < arr.length - 8 &&
				typeof msg.content === 'string' &&
				msg.content.length > 2000
			) {
				return {
					...msg,
					content: `${msg.content.slice(0, 2000)}\n... [older tool output compacted]`,
				};
			}
			return msg;
		});
		this.conversationHistory = trimmed;
	}

	private getPreferredWorkspaceRoot(): string {
		const activeDocUri = vscode.window.activeTextEditor?.document.uri;
		if (activeDocUri) {
			const folder = vscode.workspace.getWorkspaceFolder(activeDocUri);
			if (folder) {
				return folder.uri.fsPath;
			}
		}
		const root = this.getWorkspaceCwd();
		if (!root) {
			throw new Error('请先打开一个 VS Code 工作区。');
		}
		return root;
	}

	private buildDefaultTaskContextRefs(): TaskContextRef[] {
		const entries = this.turnContexts ?? this.editorContext.entries;
		// 派工预算独立于聊天。工作项保留原附件，派工单展示下发时裁剪过的正文。
		const limit = Math.min(
			TASK_CONTEXT_REF_CHARS,
			Math.floor(16_000 / Math.max(1, entries.length)),
		);
		return entries.map((entry) => ({
			kind: entry.type === 'selectedCode' ? 'selection' : 'file',
			label: entry.title,
			path: entry.fileName,
			lineStart: entry.lineStart,
			lineEnd: entry.lineEnd,
			snapshot: entry.content.slice(0, limit),
			snapshotTruncated: entry.truncated || entry.content.length > limit || undefined,
			source: 'vscode.editor',
			dirtyEditorSnapshot: entry.dirty,
		}));
	}

	private async explainTaskInChat(taskId: string): Promise<void> {
		const task = this.taskManager.getTask(taskId);
		if (!task) {
			throw new Error(`找不到任务 ${taskId}`);
		}
		await this.sendMessage(
			{
				type: 'chat/send',
				assistant: this.lastAssistant,
				model: this.lastAssistantModel ?? '',
				message: task.reviewOf
					? `请查阅验收任务 ${taskId} 的审阅结论，以及原任务 ${task.reviewOf} 的派工单、diff 和命令结果。逐条说明验收条件通过、需要修订或待核实的情况。`
					: `请基于真实证据解释任务 ${taskId}（目标：${task.brief.goal}）的改动结果：先调用 get_task、read_task_diff 和 read_verification，再分别说明实际改动、设计意图、验证命令结果以及仍待核实的部分。`,
			},
			true,
		);
	}

	/**
	 * 构建子代理共享上下文
	 * @returns 子代理共享上下文
	 * @description 构建子代理共享上下文，包含工作根目录、编辑器上下文、最近消息等。
	 */
	private buildSubAgentSharedContext(): SubAgentSharedContext {
		const editorContext = (this.turnContexts ?? this.editorContext.entries).at(-1);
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
			editorContext,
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
<html lang="zh-CN">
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

			try {
				provider.addEditorContext(editor.document, editor.selection);
				await revealSidebar();
			} catch (error) {
				void vscode.window.showWarningMessage((error as Error).message);
			}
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

			try {
				provider.addEditorContext(editor.document);
				await revealSidebar();
			} catch (error) {
				void vscode.window.showWarningMessage((error as Error).message);
			}
		},
	);

	context.subscriptions.push(
		// 统一交给 subscriptions 托管，扩展卸载或停用时会自动释放这些资源。
		vscode.window.registerWebviewViewProvider(CodeWizSidebarProvider.viewType, provider),
		vscode.commands.registerCommand('codeWiz.openWorkbench', () => provider.openWorkbench()),
		openSidebarCommand,
		addSelectedCodeCommand,
		addCurrentFileCommand,
		openLogFolderCommand,
	);
}

async function canonicalDocumentPath(uri: vscode.Uri): Promise<string> {
	const filePath = uri.fsPath;
	try {
		// workspaceRoot 在创建 checkpoint 时已经 realpath；这里也规范化文档路径，
		// 避免通过符号链接打开的 dirty buffer 逃过回退前的覆盖保护。
		return await realpath(filePath);
	} catch {
		// 未落盘的新文件无法 realpath，但绝对路径仍足以判断其是否在工作区目录内。
		return path.resolve(filePath);
	}
}

function formatCheckpointFiles(files: string[]): string {
	if (files.length === 0) {
		return '无 Git 可见文件';
	}
	const visible = files.slice(0, 6);
	return `${visible.join('、')}${files.length > visible.length ? ` 等 ${files.length} 个文件` : ''}`;
}

export function deactivate() {
	const provider = activeProvider;
	activeProvider = undefined;
	return provider?.dispose();
}
