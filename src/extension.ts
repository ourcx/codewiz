import * as vscode from 'vscode';
import * as crypto from 'node:crypto';

type SidebarMessage = {
	type: 'selectedCode' | 'currentFile';
	title: string;
	fileName: string;
	language: string;
	content: string;
};

// 这个 Provider 负责管理侧边栏 Webview 的整个生命周期，
// 同时把扩展侧拿到的编辑器内容转发给前端 React 页面。
class CodeWizSidebarProvider implements vscode.WebviewViewProvider {
	public static readonly viewType = 'codeWiz.sidebar';
	private view?: vscode.WebviewView;
	private pendingMessages: SidebarMessage[] = [];

	public constructor(private readonly extensionUri: vscode.Uri) { }

	public resolveWebviewView(webviewView: vscode.WebviewView) {
		this.view = webviewView;
		const webview = webviewView.webview;

		webview.options = {
			enableScripts: true,
			// 只允许 Webview 读取扩展 dist 目录下的资源，避免随意访问本地文件。
			localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist')],
		};

		webview.html = this.getHtml(webview);
		// 有些命令会在侧边栏真正渲染出来之前就被触发。
		// 这里在 Webview 初始化完成后，把之前暂存的消息一次性补发出去。
		this.flushPendingMessages();
	}

	public postMessage(message: SidebarMessage) {
		if (!this.view) {
			// 如果侧边栏还没创建出来，直接发送消息会丢失。
			// 所以先放进队列，等 resolveWebviewView 执行后再统一发送。
			this.pendingMessages.push(message);
			return;
		}

		void this.view.webview.postMessage(message);
	}

	private flushPendingMessages() {
		if (!this.view || this.pendingMessages.length === 0) {
			return;
		}

		for (const message of this.pendingMessages) {
			void this.view.webview.postMessage(message);
		}

		this.pendingMessages = [];
	}

	private getHtml(webview: vscode.Webview) {
		const scriptUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'main.js')
		);
		const styleUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'main.css')
		);
		// 每次生成一个随机 nonce，配合 CSP 只允许当前这次注入的脚本执行。
		const nonce = crypto.randomUUID().replace(/-/g, '');

		// 这里返回的是 Webview 的宿主 HTML。
		// 页面本身很薄，只负责挂载一个 root 节点，再加载 React 打出来的 bundle。
		// CSP 配置比较严格：
		// 1. default-src 'none'：默认不允许加载任何资源
		// 2. style-src 允许当前 webview 来源和内联样式
		// 3. script-src 只允许带当前 nonce 的脚本执行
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
	console.log('Congratulations, your extension "codeWiz" is now active!');
	const provider = new CodeWizSidebarProvider(context.extensionUri);

	// 所有入口命令都先把 codeWiz 侧边栏打开，再决定是否往里面发送数据。
	// 这样用户从右键菜单触发命令时，能够立即看到结果落在侧边栏里。
	const revealSidebar = async () => {
		await vscode.commands.executeCommand('workbench.view.extension.codeWiz');
	};


	// 菜单功能 打开侧边栏
	const openSidebarCommand = vscode.commands.registerCommand('codeWiz.openSidebar', async () => {
		await revealSidebar();
	});


	// 菜单功能 将选中代码传到 codeWiz
	const addSelectedCodeCommand = vscode.commands.registerCommand('codeWiz.addSelectedCode', async () => {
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
	});


	// 菜单功能 将当前文件传到 codeWiz
	const addCurrentFileCommand = vscode.commands.registerCommand('codeWiz.addCurrentFile', async () => {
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
	});

	context.subscriptions.push(
		// 统一交给 subscriptions 托管，扩展卸载或停用时会自动释放这些资源。
		vscode.window.registerWebviewViewProvider(CodeWizSidebarProvider.viewType, provider),
		openSidebarCommand,
		addSelectedCodeCommand,
		addCurrentFileCommand
	);
}

export function deactivate() { }