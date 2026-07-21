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

// webview 的完整页面状态，由扩展侧统一组装并下发。
export interface WebviewState {
	activePage: WebviewPage;
	contextMessage: SidebarContextMessage | null;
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
	  };
