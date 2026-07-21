import type { LLMConfigurationViewModel, LLMSettings } from '../integrations/llm/index.js';

// 扩展侧发给 webview 的上下文消息，供首页展示当前选中的代码或文件。
export type SidebarContextMessage = {
	type: 'selectedCode' | 'currentFile';
	title: string;
	fileName: string;
	language: string;
	content: string;
};

export type WebviewPage = 'home' | 'settings';

// 聊天消息目前只区分用户和助手两种角色，足够支撑侧边栏里的基础问答场景。
export type ChatMessageRole = 'user' | 'assistant';

// 聊天消息使用最小结构，既能支持首屏渲染，也方便扩展侧在流式过程中持续覆盖。
export interface ChatMessageState {
	id: string;
	role: ChatMessageRole;
	content: string;
	// streaming 表示 LLM 还在持续回传 token；done/error 用于页面渲染最终状态。
	status?: 'streaming' | 'done' | 'error';
	// 记录本轮消息对应的模型，便于页面上展示当前回复来自哪个模型。
	model?: string;
}

// chat 是首页对话区的最小状态快照，由扩展侧统一维护并整包下发给 webview。
export interface ChatState {
	messages: ChatMessageState[];
	isStreaming: boolean;
}

// webview 的完整页面状态，由扩展侧统一组装并下发。
export interface WebviewState {
	activePage: WebviewPage;
	contextMessage: SidebarContextMessage | null;
	chat: ChatState;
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
			// 用户输入的自然语言消息正文。
			message: string;
			// webview 当前选中的模型；扩展侧会基于它构建 src/chat 的请求。
			model: string;
	  }
	| {
			// 停止当前流式生成。
			type: 'chat/stop';
	  };
