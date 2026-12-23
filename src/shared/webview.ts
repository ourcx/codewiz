import type { ExecutionPermissionMode } from './execution-permissions.js';
import type {
	AgentModelCatalogs,
	ChatAssistant,
	ChatParticipant,
	DiscussionRounds,
	ExecutionRoute,
	TaskBackend,
} from './agent-routing.js';
import type { LLMConfigurationViewModel, LLMSettings } from '../integrations/llm/index.js';
import type { WorkbenchTab } from './workbench.js';

// 扩展侧发给 webview 的上下文消息，供首页展示当前选中的代码或文件。
export type SidebarContextMessage = {
	type: 'selectedCode' | 'currentFile';
	title: string;
	fileName: string;
	language: string;
	content: string;
};

export type EditorContextEntry = SidebarContextMessage & {
	id: string;
	lineStart?: number;
	lineEnd?: number;
	dirty: boolean;
	truncated: boolean;
	documentUri?: string;
	documentHash?: string;
};

export type WebviewPage = 'home' | 'settings';

// 聊天消息目前只区分用户和助手两种角色，足够支撑侧边栏里的基础问答场景。
export type ChatMessageRole = 'user' | 'assistant';

// 聊天消息使用最小结构，既能支持首屏渲染，也方便扩展侧在流式过程中持续覆盖。
export interface ChatMessageState {
	id: string;
	role: ChatMessageRole;
	content: string;
	// createdAt 用于把聊天消息和工具调用合并成一个统一时间线。
	// Webview 不自己造顺序，只消费扩展侧给出的稳定顺序字段。
	createdAt: number;
	// streaming 表示 LLM 还在持续回传 token；done/error 用于页面渲染最终状态。
	status?: 'streaming' | 'done' | 'error' | 'stopped';
	// 记录本轮消息对应的模型，便于页面上展示当前回复来自哪个模型。
	model?: string;
	participant?: string;
	discussionLabel?: string;
	originMessageId?: string;
	workItemId?: string;
}

// chat 是首页对话区的最小状态快照，由扩展侧统一维护并整包下发给 webview。
export interface ChatState {
	messages: ChatMessageState[];
	isStreaming: boolean;
	canConcludeDiscussion?: boolean;
}

// 工具调用在 UI 里的生命周期状态。
// 原理：
// LLM 只会告诉我们“我要调用某个 tool”，但页面需要知道这次调用现在处于哪个阶段：
// - pending_approval：等用户点允许/拒绝
// - running：用户已允许，handler 正在执行
// - done/error/denied：执行完成、失败或被用户拒绝
export type ToolExecutionStatus = 'pending_approval' | 'running' | 'done' | 'error' | 'denied';

// 独立的工具结果展示模型。
// 当前除了 text / json 之外，也支持 terminal 专用视图：
// - liveOutput 承接运行中的实时输出
// - terminal 结果视图承接最终退出信息、cwd 和是否截断
export type ToolResultView =
	| {
			// 纯文本结果，适合 terminal stdout、简单工具返回值。
			type: 'text';
			text: string;
	  }
	| {
			// 终端结果的结构化摘要。
			// 不重复存 stdout，避免和 liveOutput 渲染两份相同内容。
			type: 'terminal';
			command: string;
			cwd: string;
			exitCode: number;
			timedOut: boolean;
			truncated: boolean;
	  }
	| {
			// JSON 结果，适合 RAG 命中列表、MCP 结构化返回、内部对象。
			type: 'json';
			json: string;
	  };

// 待用户审批的工具调用。
// 这份状态只服务于“审批卡片”，审批完成后会从 pendingApprovals 移除。
export interface ToolApprovalRequestState {
	// 与本次 tool_call id 对齐，webview 点按钮时用它回传审批结果。
	id: string;
	toolName: string;
	// 参数只给预览，不直接暴露原始对象，避免 React 侧还要做序列化兜底。
	argsPreview: string;
	summary: string;
}

// 工具执行记录。
// 这份状态服务于“工具结果面板”，即使审批卡片消失，执行记录仍然可以保留给用户查看。
export interface ToolExecutionState {
	originMessageId?: string;
	// 使用 tool_call id 做主键，避免同一个工具被连续调用时状态串线。
	id: string;
	// createdAt 记录这次 tool_call 首次被模型发起的时间，用来插入对话时间线。
	createdAt: number;
	toolName: string;
	category: 'builtin' | 'skill' | 'rag' | 'terminal' | 'mcp' | 'sub_agent' | 'task';
	status: ToolExecutionStatus;
	argsPreview: string;
	// 流式工具的运行中输出，比如 terminal stdout/stderr。
	liveOutput?: string;
	// 最终结果的展示模型，后续可以继续扩展为 table/diff/terminal/ragHits 等类型。
	resultView?: ToolResultView;
}

// 工具面板的完整状态，由扩展侧统一维护。
// pendingApprovals 和 executions 分开，是为了让“审批动作”和“执行历史展示”解耦。
export interface ToolPanelState {
	pendingApprovals: ToolApprovalRequestState[];
	executions: ToolExecutionState[];
}

export interface TurnCheckpointState {
	id: string;
	createdAt: number;
	completedAt?: number;
	label: string;
	backend: 'git' | 'filesystem';
	changed: boolean;
	protectedEntries: number;
	excludedRoots: string[];
	status: 'capturing' | 'ready' | 'restored' | 'unavailable';
	reason?: string;
}

export type TaskCardStatus =
	| 'queued'
	| 'registered'
	| 'starting'
	| 'running'
	| 'awaiting_approval'
	| 'cancelling'
	| 'completed'
	| 'failed'
	| 'cancelled'
	| 'pending_reconcile';

export interface TaskCardApprovalState {
	id: string;
	kind: 'command' | 'file_change' | 'permissions' | 'other';
	summary: string;
	target?: string;
	command?: string;
	cwd?: string;
	createdAt: number;
}

export interface TaskCardState {
	originMessageId?: string;
	reviewOf?: string;
	taskId: string;
	backend: TaskBackend;
	model?: string;
	status: TaskCardStatus;
	createdAt: number;
	updatedAt: number;
	completedAt?: number;
	goal: string;
	scope: string[];
	constraints: string[];
	acceptance: string[];
	contextRefs: Array<{ label: string; path?: string; source?: string; hasSnapshot: boolean }>;
	threadId?: string;
	turnId?: string;
	lastError?: string;
	pendingApprovals: TaskCardApprovalState[];
	instructions: Array<{
		id: string;
		text: string;
		deliveryStatus: 'accepted' | 'queued_next_turn' | 'unconfirmed' | 'rejected';
		reason?: string;
		createdAt: number;
	}>;
	changedFiles: Array<{
		path: string;
		status: string;
		attribution: 'task' | 'mixed_with_preexisting' | 'mixed_with_external' | 'unverified';
	}>;
	verifications: Array<{
		id: string;
		command: string;
		status: 'running' | 'passed' | 'failed' | 'interrupted';
		exitCode: number | null;
	}>;
	executorStatement?: string;
	unverifiedNotes: string[];
	recentEvents: Array<{
		seq: number;
		type: string;
		summary: string;
		timestamp: number;
	}>;
	hasDiff: boolean;
}

// webview 的完整页面状态，由扩展侧统一组装并下发。
export interface WebviewState {
	readerInWorkbench?: boolean;
	composerDraft?: { id: string; text: string };
	workItemContinuation?: string;
	agentModels?: AgentModelCatalogs;
	activePage: WebviewPage;
	contextMessage: SidebarContextMessage | null;
	editorContexts?: EditorContextEntry[];
	chat: ChatState;
	tools: ToolPanelState;
	tasks: TaskCardState[];
	checkpoints: TurnCheckpointState[];
	llm: LLMConfigurationViewModel;
}

// 扩展 -> webview：要么同步状态，要么展示错误。
export type ExtensionToWebviewMessage =
	| {
			type: 'webview/state';
			state: WebviewState;
	  }
	| {
			type: 'webview/error';
			message: string;
	  };

// webview -> 扩展：通知初始化、切页、请求设置或保存设置。
export type WebviewToExtensionMessage =
	| {
			type: 'webview/ready';
	  }
	| { type: 'context/add-editor' }
	| { type: 'context/clear' }
	| { type: 'context/remove'; id: string }
	| { type: 'workbench/open'; tab?: WorkbenchTab }
	| { type: 'composer/draft-consumed'; id: string }
	| { type: 'workbench/cancel-continuation' }
	| {
			type: 'navigation/change';
			page: WebviewPage;
	  }
	| {
			type: 'settings/request';
	  }
	| {
			type: 'settings/save';
			settings: LLMSettings;
	  }
	| {
			type: 'chat/send';
			discussionRounds?: DiscussionRounds;
			participants?: ChatParticipant[];
			leadAgent?: ChatAssistant;
			assistant?: ChatAssistant;
			execution?: ExecutionRoute;
			executionModel?: string;
			permissionMode?: ExecutionPermissionMode;
			// 用户输入的自然语言消息正文。
			message: string;
			// webview 当前选中的模型；扩展侧会基于它构建 src/chat 的请求。
			model: string;
	  }
	| {
			// 停止当前流式生成。
			type: 'chat/stop' | 'chat/conclude';
	  }
	| {
			// webview 把用户对工具调用的审批结果发回扩展侧。
			// 扩展侧收到后会 resolve 对应 Promise，让 agent loop 继续或拒绝执行。
			type: 'tool/approval-response';
			requestId: string;
			approved: boolean;
	  }
	| {
			// 将工作树恢复到指定轮次开始前；扩展侧会再次做脏编辑器检查和确认。
			type: 'checkpoint/rollback';
			checkpointId: string;
	  }
	| {
			// 取消指定后台 Codex 任务（与停聊天完全解耦）。
			type: 'task/cancel';
			taskId: string;
	  }
	| {
			// 回传任务卡上的 Codex 审批决定。
			type: 'task/approval-response';
			taskId: string;
			approvalId: string;
			approved: boolean;
	  }
	| {
			// 尝试核对断线/重启后处于 pending_reconcile 状态的任务。
			type: 'task/reconcile';
			taskId: string;
	  }
	| {
			// 从任务卡发起绑定 taskId 的“解释改动”对话。
			type: 'task/explain' | 'task/review';
			taskId: string;
	  }
	| {
			// 在 VS Code 编辑器中打开该任务的完整差异视图。
			type: 'task/open-diff';
			taskId: string;
	  }
	| {
			type: 'telemetry/event';
			name: string;
			props?: Record<string, unknown>;
	  };
