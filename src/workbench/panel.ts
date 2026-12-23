import { telemetry } from '../integrations/telemetry/index.js';
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { isTaskBackend } from '../shared/agent-routing.js';
import { formatDispatchPrompt } from '../agent/tasks/manager.js';
import type { SidebarTaskService } from '../agent/tasks/serviceClient.js';
import type {
	ContextFreshness,
	SavedCapability,
	WorkbenchAction,
	WorkbenchHostMessage,
	WorkbenchSnapshot,
	WorkbenchTab,
} from '../shared/workbench.js';
import {
	openTaskArtifactFile,
	openTaskDiffDocument,
	openTaskVerification,
} from '../agent/tasks/vscodeArtifacts.js';
import type { CapabilityInventory } from '../shared/agent-capabilities.js';
import type { EditorContextStore } from '../shared/editor-context.js';

type WorkbenchHost = {
	refresh: () => Promise<void>;
	resumeWorkItem: (turnId: string) => Promise<void>;
	openTurnAttachment: (turnId: string, attachmentId: string) => Promise<void>;
	checkTurnContext: (turnId: string) => Promise<Record<string, ContextFreshness>>;
	readAgentInventory: () => Promise<CapabilityInventory>;
	respondToolApproval: (id: string, approved: boolean) => Promise<void>;
	applyCapability: (capability: SavedCapability) => Promise<void>;
};

export class CodeWizWorkbench implements vscode.Disposable {
	private static readonly viewType = 'codeWiz.workbench';
	private readonly serializer: vscode.Disposable;
	private readonly resourceRoot: vscode.Uri;
	private panel?: vscode.WebviewPanel;
	private snapshot?: WorkbenchSnapshot;
	private requestedTab?: WorkbenchTab;
	private activeTab?: WorkbenchTab;
	private disposed = false;
	private inventory?: CapabilityInventory;
	private inventoryTimer?: ReturnType<typeof setInterval>;
	private inventoryRefresh?: Promise<void>;
	private capabilityWrites: Promise<void> = Promise.resolve();

	get readerVisible() {
		return Boolean(this.panel?.visible && this.activeTab === 'sessions');
	}

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly workspaceState: vscode.Memento,
		private readonly context: EditorContextStore,
		private readonly tasks: Pick<
			SidebarTaskService,
			| 'getTask'
			| 'readTaskDiff'
			| 'readVerification'
			| 'respondApproval'
			| 'startReview'
			| 'reconcileTask'
		>,
		private readonly host: WorkbenchHost,
	) {
		this.resourceRoot = vscode.Uri.joinPath(extensionUri, 'dist', 'webview');
		this.serializer = vscode.window.registerWebviewPanelSerializer(CodeWizWorkbench.viewType, {
			deserializeWebviewPanel: async (panel) => this.attach(panel),
		});
	}

	open(tab?: WorkbenchTab, preserveFocus = false) {
		if (this.panel) {
			this.panel.reveal(this.panel.viewColumn, preserveFocus);
			if (tab) {
				this.requestedTab = tab;
				void this.selectRequestedTab(this.panel);
			}
			return;
		}
		this.requestedTab = tab;
		this.attach(
			vscode.window.createWebviewPanel(
				CodeWizWorkbench.viewType,
				'CodeWiz 工作台',
				{ viewColumn: vscode.ViewColumn.Active, preserveFocus },
				{ retainContextWhenHidden: true },
			),
		);
	}

	async publish(snapshot: WorkbenchSnapshot) {
		this.snapshot = { ...snapshot, capabilities: this.capabilities() };
		if (this.panel?.visible)
			await this.send(this.panel, { type: 'state', snapshot: this.snapshot });
	}

	dispose() {
		this.disposed = true;
		this.serializer.dispose();
		clearInterval(this.inventoryTimer);
		this.panel?.dispose();
	}

	private attach(panel: vscode.WebviewPanel) {
		this.panel = panel;
		this.activeTab = undefined;
		panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'src', 'public', 'Wizard.png');
		panel.webview.options = { enableScripts: true, localResourceRoots: [this.resourceRoot] };
		const receive = panel.webview.onDidReceiveMessage((message: WorkbenchAction) => {
			void this.handle(panel, message).catch((error: unknown) => {
				void this.send(panel, {
					type: 'error',
					message: error instanceof Error ? error.message : '工作台操作失败。',
				});
			});
		});
		let visible = panel.visible;
		const visibility = panel.onDidChangeViewState(() => {
			if (visible === panel.visible) return;
			visible = panel.visible;
			this.syncInventoryRefresh(panel);
			void this.host.refresh();
		});
		panel.onDidDispose(() => {
			receive.dispose();
			visibility.dispose();
			if (this.panel === panel) {
				this.panel = undefined;
				this.requestedTab = undefined;
				this.activeTab = undefined;
				clearInterval(this.inventoryTimer);
				if (!this.disposed) void this.host.refresh();
			}
		});
		panel.webview.html = this.html(panel.webview);
	}

	private async selectRequestedTab(panel: vscode.WebviewPanel) {
		const tab = this.requestedTab;
		if (
			tab &&
			(await this.send(panel, { type: 'select-tab', tab, followLatest: tab === 'sessions' })) &&
			this.requestedTab === tab
		) {
			this.requestedTab = undefined;
		}
	}

	private async handle(panel: vscode.WebviewPanel, message: WorkbenchAction) {
		switch (message.type) {
			case 'ready':
				await this.selectRequestedTab(panel);
				if (this.snapshot) await this.send(panel, { type: 'state', snapshot: this.snapshot });
				else await this.host.refresh();
				return;
			case 'view-tab':
				if (this.activeTab !== message.tab) {
					this.activeTab = message.tab;
					this.syncInventoryRefresh(panel);
					telemetry.track('workbench.view', { tab: message.tab });
					await this.host.refresh();
				}
				return;
			case 'refresh-capability-inventory':
				if (panel.visible && this.activeTab === 'capabilities') {
					telemetry.track('workbench.capability.refresh');
					await this.refreshInventory(panel);
				}
				return;
			case 'save-capability': {
				// 串行写入，连续保存来自不同模型的回复时不会覆盖前一份。
				const operation = this.capabilityWrites
					.catch(() => undefined)
					.then(() => this.saveCapability(message));
				this.capabilityWrites = operation;
				await operation;
				await this.send(panel, { type: 'capability-saved' });
				await this.host.refresh();
				return;
			}
			case 'apply-capability': {
				const capability = this.capabilities().find(({ id }) => id === message.id);
				if (!capability) throw new Error('这项能力已不存在。');
				telemetry.track('workbench.capability.apply');
				await this.host.applyCapability(capability);
				return;
			}
			case 'resume-work-item':
				await this.host.resumeWorkItem(message.turnId);
				return;
			case 'open-work-item-context':
				await this.host.openTurnAttachment(message.turnId, message.attachmentId);
				return;
			case 'check-work-item-context':
				await this.send(panel, {
					type: 'context-freshness',
					turnId: message.turnId,
					entries: await this.host.checkTurnContext(message.turnId),
				});
				return;
			case 'open-task-dispatch': {
				const task = this.tasks.getTask(message.taskId);
				if (!task) throw new Error('找不到这项任务。');
				telemetry.track('workbench.task.open_dispatch', { backend: task.backend });
				const document = await vscode.workspace.openTextDocument({
					content: formatDispatchPrompt(task.brief, task.workspaceRoot, Boolean(task.reviewOf)),
					language: 'plaintext',
				});
				await vscode.window.showTextDocument(document, { preview: true });
				return;
			}
			case 'review-task':
				if (message.backend !== undefined && !isTaskBackend(message.backend))
					throw new Error('验收执行端无效。');
				telemetry.track('workbench.task.review', { backend: message.backend });
				await this.tasks.startReview(message.taskId, message.backend);
				await this.host.refresh();
				return;
			case 'reconcile-task':
				telemetry.track('workbench.task.reconcile');
				await this.tasks.reconcileTask(message.taskId);
				await this.host.refresh();
				return;
			case 'add-context-files': {
				const files = await vscode.window.showOpenDialog({
					defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
					canSelectMany: true,
					openLabel: '加入上下文',
				});
				if (!files?.length) return;
				try {
					for (const file of files) {
						this.context.add(await vscode.workspace.openTextDocument(file));
					}
				} finally {
					await this.host.refresh();
				}
				return;
			}
			case 'remove-context':
				this.context.remove(message.id);
				await this.host.refresh();
				return;
			case 'clear-context':
				this.context.clear();
				await this.host.refresh();
				return;
			case 'tool-approval':
				await this.host.respondToolApproval(message.id, message.approved);
				return;
			case 'task-approval':
				await this.tasks.respondApproval(message.taskId, message.approvalId, message.approved);
				await this.host.refresh();
				return;
			case 'open-file':
				if (message.filePath)
					await openTaskArtifactFile(this.tasks, message.taskId, message.filePath);
				return;
			case 'open-diff':
				await openTaskDiffDocument(this.tasks, message.taskId, message.filePath);
				return;
			case 'open-verification':
				await openTaskVerification(this.tasks, message.taskId, message.verificationId);
		}
	}

	private syncInventoryRefresh(panel: vscode.WebviewPanel) {
		clearInterval(this.inventoryTimer);
		if (!panel.visible || this.activeTab !== 'capabilities' || this.disposed) return;
		void this.refreshInventory(panel);
		this.inventoryTimer = setInterval(() => void this.refreshInventory(panel), 15_000);
	}

	private async refreshInventory(panel: vscode.WebviewPanel) {
		if (this.inventoryRefresh) return this.inventoryRefresh;
		this.inventoryRefresh = (async () => {
			await this.send(panel, {
				type: 'capability-inventory',
				inventory: this.inventory,
				refreshing: true,
			}).catch(() => false);
			let error: string | undefined;
			try {
				this.inventory = await this.host.readAgentInventory();
			} catch {
				error = '暂时无法读取能力清单。可以手动刷新重试。';
			}
			if (this.panel?.visible && this.activeTab === 'capabilities') {
				await this.send(this.panel, {
					type: 'capability-inventory',
					inventory: this.inventory,
					refreshing: false,
					error,
				}).catch(() => false);
			}
		})().finally(() => {
			this.inventoryRefresh = undefined;
		});
		return this.inventoryRefresh;
	}

	private capabilities() {
		return this.workspaceState.get<SavedCapability[]>('codeWiz.capabilities', []);
	}

	private async saveCapability(message: Extract<WorkbenchAction, { type: 'save-capability' }>) {
		const title = typeof message.title === 'string' ? message.title.trim() : '';
		const text = typeof message.text === 'string' ? message.text.trim() : '';
		if (!title || title.length > 80 || !text || text.length > 16_000) {
			throw new Error('请填写名称和正文。名称最多 80 字，正文最多 16,000 字。');
		}
		const entries = this.capabilities();
		const original = message.id ? entries.find((entry) => entry.id === message.id) : undefined;
		if (message.id && !original) throw new Error('这项能力已不存在。');
		const reply = this.snapshot?.conversation?.messages.find(
			({ id, role }) => id === message.replyId && role === 'assistant',
		);
		const capability: SavedCapability = {
			id: original?.id ?? randomUUID(),
			title,
			text,
			source:
				original?.source ??
				(reply
					? { replyId: reply.id, participant: reply.participant, model: reply.model }
					: undefined),
		};
		await this.workspaceState.update('codeWiz.capabilities', [
			capability,
			...entries.filter(({ id }) => id !== capability.id),
		]);
		telemetry.track('workbench.capability.save', { edited: Boolean(original) });
	}

	private async send(panel: vscode.WebviewPanel, message: WorkbenchHostMessage) {
		return this.panel === panel && panel.webview.postMessage(message);
	}

	private html(webview: vscode.Webview) {
		const script = webview.asWebviewUri(vscode.Uri.joinPath(this.resourceRoot, 'workbench.js'));
		const style = webview.asWebviewUri(vscode.Uri.joinPath(this.resourceRoot, 'workbench.css'));
		const nonce = randomUUID().replaceAll('-', '');
		return `<!doctype html>
<html lang="zh-CN">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'">
	<link rel="stylesheet" href="${style}">
	<title>CodeWiz 工作台</title>
</head>
<body>
	<div id="root"></div>
	<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
	}
}
