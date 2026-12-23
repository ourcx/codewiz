import type { ExecutionPermissionMode } from '../../shared/execution-permissions.js';
import type {
	ChatAssistant,
	ChatParticipant,
	DiscussionRounds,
} from '../../shared/agent-routing.js';
import type { WorkbenchTab } from '../../shared/workbench.js';
import React from 'react';

import {
	DEFAULT_CODEWIZ_SETTINGS,
	DEFAULT_TERMINAL_SETTINGS,
} from '../../integrations/llm/settings';
import type {
	ExtensionToWebviewMessage,
	WebviewState,
	WebviewToExtensionMessage,
} from '../../shared/webview';

// VS Code Webview API 只能获取一次。
// 这里在模块初始化阶段缓存成单例，避免 React.StrictMode 下重复调用 acquireVsCodeApi。
//
// 原理：
// Webview 页面运行在一个浏览器沙箱里，想和扩展侧通信，必须先拿到 VS Code 注入的 API 对象。
// 这个对象相当于“消息通道句柄”，后续所有 postMessage 都依赖它。
// 因为 VS Code 明确限制 acquireVsCodeApi() 只能调用一次，所以这里做成模块级单例。
const vscodeApi = window.acquireVsCodeApi?.<WebviewToExtensionMessage>();

// Webview 在扩展消息尚未返回前的兜底状态，保证首屏可以安全渲染。
//
// 原理：
// React 首次渲染发生在扩展侧回消息之前，如果没有一份可用的初始状态：
// - 页面会出现大量 undefined 判断
// - provider/model/options 这些字段可能导致组件直接报错
// 所以先给一份“最小可渲染状态”，等扩展侧把真实状态发回来后再整体替换。
function createFallbackState(): WebviewState {
	return {
		activePage: 'home',
		contextMessage: null,
		// 先给一份空聊天状态，保证首页在扩展侧状态回来前也能稳定渲染。
		chat: {
			messages: [],
			isStreaming: false,
		},
		tools: {
			pendingApprovals: [],
			executions: [],
		},
		tasks: [],
		checkpoints: [],
		llm: {
			settings: {
				providerId: 'anthropic',
				protocol: 'anthropic_messages',
				model: '',
				apiKey: '',
				useCustomBaseUrl: false,
				baseUrl: '',
				timeoutMs: 60_000,
				enableFallback: false,
				terminalSettings: DEFAULT_TERMINAL_SETTINGS,
				codewizSettings: DEFAULT_CODEWIZ_SETTINGS,
			},
			providers: [],
			provider: {
				id: 'anthropic',
				label: 'Anthropic',
				description: '',
				providerType: 'anthropic' as never,
				defaultProtocol: 'anthropic_messages',
				supportedProtocols: [],
				defaultBaseUrl: '',
				apiKeyLabel: 'API 密钥',
				apiKeyPlaceholder: '',
				baseUrlPlaceholder: '',
				models: [],
			},
			selectedModel: undefined,
			providerOptions: [],
			protocolOptions: [],
			modelOptions: [],
		},
	};
}

// 统一封装 webview 与扩展侧的消息通信：
// 1. 接收扩展同步过来的完整状态；
// 2. 暴露切页、请求设置、保存设置、发送消息、停止生成等动作给页面组件使用。
//
// 原理：
// 这个 hook 相当于 webview 侧的“通信适配层”：
// - 对上，给 React 页面暴露简单的 state / error / action
// - 对下，负责监听 window message 和调用 vscodeApi.postMessage
//
// 这样页面组件就不需要关心：
// - VS Code API 什么时候拿
// - message event 怎么绑定和释放
// - 扩展侧到底回了什么消息类型
export function useExtensionMessage() {
	const [state, setState] = React.useState<WebviewState>(() => createFallbackState());
	const [error, setError] = React.useState<string | null>(null);

	React.useEffect(() => {
		// 所有扩展侧消息都在这里统一接收，页面只消费整理后的 state。
		//
		// 原理：
		// 对 webview 来说，扩展侧返回的数据本质上就是浏览器里的 postMessage 事件。
		// 这里把底层消息翻译成两个前端状态：
		// - webview/state -> 刷新整页状态
		// - webview/error -> 展示错误横幅
		const handleMessage = (event: MessageEvent<ExtensionToWebviewMessage>) => {
			if (event.data.type === 'webview/state') {
				// 扩展侧发来新的完整状态后，直接整体覆盖。
				// 这种“整包替换”比前端自己拼局部状态更不容易出现不一致。
				setState(event.data.state);
				setError(null);
				return;
			}

			if (event.data.type === 'webview/error') {
				// 扩展侧把失败原因显式透传回来，页面只负责展示。
				setError(event.data.message);
			}
		};

		window.addEventListener('message', handleMessage);
		// 页面挂载后立即通知扩展侧，主动拉取一次最新状态。
		//
		// 原理：
		// Webview 自己并不知道当前 activePage、最近一次上下文、已保存的 LLM 配置是什么，
		// 所以首次挂载时必须发送一个 ready 信号，让扩展侧把“当前快照”推回来。
		vscodeApi?.postMessage({ type: 'webview/ready' });

		return () => {
			// Webview 重新挂载或销毁时，及时解绑监听，避免重复订阅。
			window.removeEventListener('message', handleMessage);
		};
	}, []);

	const postMessage = React.useCallback((message: WebviewToExtensionMessage) => {
		// 所有发往扩展侧的动作统一走这里，页面组件只表达“意图”，
		// 比如切页、请求设置、保存设置，真正执行仍由扩展侧完成。
		vscodeApi?.postMessage(message);
	}, []);

	const sendChat = React.useCallback(
		(
			message: string,
			participants: ChatParticipant[],
			permissionMode?: ExecutionPermissionMode,
			leadAgent?: ChatAssistant,
			discussionRounds?: DiscussionRounds,
		) => {
			postMessage({
				type: 'chat/send',
				message,
				model: participants[0]?.model ?? '',
				participants,
				leadAgent,
				discussionRounds,
				permissionMode,
			});
		},
		[postMessage],
	);

	return {
		state,
		error,
		navigate(page: WebviewState['activePage']) {
			// 通知扩展侧切页，而不是由前端本地私自改 activePage，
			// 这样页面刷新后仍能恢复到扩展侧记录的当前页。
			postMessage({ type: 'navigation/change', page });
		},
		requestSettings() {
			// 显式向扩展侧拉取最新设置，适合后续做“进入设置页时强制刷新”之类场景。
			postMessage({ type: 'settings/request' });
		},
		saveSettings(settings: WebviewState['llm']['settings']) {
			// 页面只提交表单草稿，真正的归一化、持久化、安全存储都在扩展侧做。
			postMessage({ type: 'settings/save', settings });
		},
		trackEvent(name: string, props?: Record<string, unknown>) {
			// Webview 没有文件系统，结构化埋点统一转发到扩展侧落盘。
			postMessage({ type: 'telemetry/event', name, props });
		},
		sendChat,
		addEditorContext() {
			postMessage({ type: 'context/add-editor' });
		},
		clearEditorContext() {
			postMessage({ type: 'context/clear' });
		},
		removeEditorContext(id: string) {
			postMessage({ type: 'context/remove', id });
		},
		cancelWorkItemContinuation() {
			postMessage({ type: 'workbench/cancel-continuation' });
		},
		consumeComposerDraft(id: string) {
			postMessage({ type: 'composer/draft-consumed', id });
		},
		openWorkbench(tab?: WorkbenchTab) {
			postMessage({ type: 'workbench/open', tab });
		},
		concludeDiscussion() {
			postMessage({ type: 'chat/conclude' });
		},
		stopChat() {
			// 停止生成直接通知扩展侧中止 AbortController，对前端来说不需要感知 src/chat 的取消细节。
			postMessage({ type: 'chat/stop' });
		},
		approveToolCall(requestId: string) {
			// 审批按钮只回传“用户决定”，真正的继续执行、拒绝回填都在扩展侧处理。
			postMessage({ type: 'tool/approval-response', requestId, approved: true });
		},
		denyToolCall(requestId: string) {
			// webview 不直接改本地工具状态，而是交给扩展侧统一更新 pending/execution 两份状态。
			postMessage({ type: 'tool/approval-response', requestId, approved: false });
		},
		rollbackCheckpoint(checkpointId: string) {
			// 回滚检查点也只表达“我要回滚到哪个”，真正的请求 LLM、维护流式状态都交给扩展侧。
			postMessage({ type: 'checkpoint/rollback', checkpointId });
		},
		cancelTask(taskId: string) {
			postMessage({ type: 'task/cancel', taskId });
		},
		respondTaskApproval(taskId: string, approvalId: string, approved: boolean) {
			postMessage({ type: 'task/approval-response', taskId, approvalId, approved });
		},
		reconcileTask(taskId: string) {
			postMessage({ type: 'task/reconcile', taskId });
		},
		reviewTask(taskId: string) {
			postMessage({ type: 'task/review', taskId });
		},
		explainTask(taskId: string) {
			postMessage({ type: 'task/explain', taskId });
		},
		openTaskDiff(taskId: string) {
			postMessage({ type: 'task/open-diff', taskId });
		},
	};
}
