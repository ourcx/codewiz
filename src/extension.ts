import * as vscode from 'vscode';
import * as crypto from 'node:crypto';

import {
	buildLLMConfigurationViewModel,
	normalizeLLMSettings,
	type LLMSettings,
} from './integrations/llm/settings.js';
import { createLLMClient } from './integrations/llm/index.js';
import type { LLMMessage } from './chat/basics/message.js';
import type {
	ChatMessageState,
	ExtensionToWebviewMessage,
	SidebarContextMessage,
	WebviewPage,
	WebviewState,
	WebviewToExtensionMessage,
} from './shared/webview';

// 普通 LLM 配置序列化到 globalState，便于扩展重启后恢复。
const LLM_SETTINGS_STORAGE_KEY = 'codeWiz.llmSettings';
// API Key 单独放到 VS Code secrets，避免和普通配置一起明文持久化。
const LLM_API_KEY_SECRET_KEY = 'codeWiz.llmApiKey';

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
	// 缓存最近一次上下文消息，这样页面切换或重新渲染后仍能恢复展示。
	private latestContextMessage: SidebarContextMessage | null = null;
	// 扩展侧维护当前页面路由，webview 刷新后可以重新恢复到正确页面。
	private activePage: WebviewPage = 'home';
	// 聊天记录和生成状态也放在扩展侧，避免 webview 刷新后丢失当前会话。
	private chatMessages: ChatMessageState[] = [];
	private isStreaming = false;
	private activeChatAbortController?: AbortController;

	public constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly extensionContext: vscode.ExtensionContext,
	) {}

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

	private async handleWebviewMessage(message: WebviewToExtensionMessage) {
		try {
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
		const apiKey = (await this.extensionContext.secrets.get(LLM_API_KEY_SECRET_KEY)) ?? '';
		return normalizeLLMSettings({
			...stored,
			apiKey,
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
		const { apiKey, ...rest } = normalized;

		await this.extensionContext.globalState.update(LLM_SETTINGS_STORAGE_KEY, rest);

		if (apiKey.trim()) {
			await this.extensionContext.secrets.store(LLM_API_KEY_SECRET_KEY, apiKey.trim());
		} else {
			await this.extensionContext.secrets.delete(LLM_API_KEY_SECRET_KEY);
		}

		void vscode.window.showInformationMessage(
			`已切换到 ${buildLLMConfigurationViewModel(normalized).provider.label} / ${normalized.model}`,
		);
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

		const userMessageId = crypto.randomUUID();
		const assistantMessageId = crypto.randomUUID();

		this.chatMessages = [
			...this.chatMessages,
			{
				id: userMessageId,
				role: 'user',
				content: prompt,
				status: 'done',
				model: settings.model,
			},
			{
				id: assistantMessageId,
				role: 'assistant',
				content: '',
				status: 'streaming',
				model: settings.model,
			},
		];
		this.isStreaming = true;
		await this.postState();

		const abortController = new AbortController();
		this.activeChatAbortController = abortController;
		const client = createLLMClient(settings, {
			enableFallback: settings.enableFallback,
		});

		try {
			// 这里直接消费 src/chat 的统一流式事件，不和具体厂商协议耦合。
			for await (const event of client.streamChat({
				model: settings.model,
				messages: this.buildChatRequestMessages(),
				signal: abortController.signal,
			})) {
				if (event.type === 'text_delta') {
					// 每拿到一个增量 token，就把 assistant 消息内容向后追加，再把完整 state 推回 webview。
					this.updateChatMessage(assistantMessageId, (current) => ({
						...current,
						content: current.content + event.delta,
						status: 'streaming',
					}));
					await this.postState();
					continue;
				}

				if (event.type === 'done') {
					// done 事件表示 provider 已经结束流式输出，这里把消息状态收敛成最终完成态。
					this.updateChatMessage(assistantMessageId, (current) => ({
						...current,
						content: event.response.content || current.content,
						status: 'done',
					}));
					await this.postState();
					continue;
				}

				if (event.type === 'error') {
					// provider 主动返回错误事件时，既要更新消息状态，也要给页面一条错误横幅。
					this.updateChatMessage(assistantMessageId, (current) => ({
						...current,
						content: current.content || event.error.message,
						status: 'error',
					}));
					await this.postState();
					await this.postWebviewMessage({
						type: 'webview/error',
						message: event.error.message,
					});
				}
			}
		} catch (error) {
			if (abortController.signal.aborted) {
				this.updateChatMessage(assistantMessageId, (current) => ({
					...current,
					status: current.content.trim() ? 'done' : 'error',
					content: current.content.trim() ? current.content : '已停止生成。',
				}));
				return;
			}

			const errorMessage = error instanceof Error ? error.message : '请求模型失败，请稍后重试。';
			this.updateChatMessage(assistantMessageId, (current) => ({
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
			this.isStreaming = false;
			this.updateChatMessage(assistantMessageId, (current) => {
				if (current.status !== 'streaming') {
					return current;
				}
				return {
					...current,
					status: current.content.trim() ? 'done' : 'error',
					content: current.content.trim() ? current.content : '模型没有返回内容。',
				};
			});
			await this.postState();
		}
	}

	/**
	 * 停止当前正在生成的回复
	 */
	private async stopMessage() {
		// 停止按钮只做一件事：中止当前 AbortController。
		// 真正的状态收尾统一放在 sendMessage 的 finally 里，避免分散处理。
		this.activeChatAbortController?.abort();
	}

	/**
	 * 构建聊天请求消息
	 * @returns 聊天请求消息
	 */
	private buildChatRequestMessages(): LLMMessage[] {
		// 发给模型的 messages 由“编辑器上下文 + 历史聊天消息”两部分组成。
		// 这样模型既能看到用户刚选中的代码，也能看到当前对话历史。
		const messages: LLMMessage[] = [];

		if (this.latestContextMessage) {
			messages.push({
				role: 'system',
				content: [
					'You are helping the user inside a VS Code sidebar.',
					'Use the following editor context when it is relevant.',
					`Context Type: ${this.latestContextMessage.title}`,
					`File: ${this.latestContextMessage.fileName}`,
					`Language: ${this.latestContextMessage.language}`,
					'Context Content:',
					this.latestContextMessage.content,
				].join('\n'),
			});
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
				content: message.content,
			});
		}

		return messages;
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

export function activate(context: vscode.ExtensionContext) {
	// 扩展激活时只创建一个 provider 实例，作为整个侧边栏的状态中枢。
	//
	// 原理：
	// activate 是扩展入口，只会在扩展被真正唤起时执行。
	// 这里完成两件事：
	// 1. 注册侧边栏 provider，让 VS Code 知道如何创建 codeWiz 的 webview
	// 2. 注册命令，让编辑器里的右键菜单/命令面板可以把上下文送进侧边栏
	const provider = new CodeWizSidebarProvider(context.extensionUri, context);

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
	);
}

export function deactivate() {}
