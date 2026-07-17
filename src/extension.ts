// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';

class CodewizSidebarProvider implements vscode.WebviewViewProvider {
	public static readonly viewType = 'codewiz.sidebar';

	public resolveWebviewView(webviewView: vscode.WebviewView) {
		webviewView.webview.options = {
			enableScripts: true,
		};

		webviewView.webview.html = this.getHtml();
	}

	private getHtml() {
		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1.0" />
	<title>Codewiz</title>
</head>
<body>
	<h3>Codewiz Sidebar</h3>
	<p>Sidebar loaded successfully.</p>
</body>
</html>`;
	}
}

// This method is called when your extension is activated
// Your extension is activated the very first time the command is executed
export function activate(context: vscode.ExtensionContext) {
	// Use the console to output diagnostic information (console.log) and errors (console.error)
	// This line of code will only be executed once when your extension is activated
	console.log('Congratulations, your extension "codewiz" is now active!');
	const provider = new CodewizSidebarProvider();

	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(CodewizSidebarProvider.viewType, provider)
	);
}

// This method is called when your extension is deactivated
export function deactivate() {}