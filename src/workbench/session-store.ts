import type { Memento } from 'vscode';
import type { LLMMessage } from '../chat/basics/message.js';
import type {
	ChatMessageState,
	EditorContextEntry,
	ToolExecutionState,
} from '../shared/webview.js';
import type { DiscussionContextSnapshot } from '../shared/workbench.js';

export interface FrozenTurnContext {
	attachments: EditorContextEntry[];
	discussion?: DiscussionContextSnapshot;
}

export interface WorkbenchSessionState {
	version: 1;
	conversationId: string;
	messages: ChatMessageState[];
	history: LLMMessage[];
	tools: ToolExecutionState[];
	contexts: Record<string, FrozenTurnContext>;
}

const storageKey = 'codeWiz.workbench.session.v1';

export function restoreSession(state: WorkbenchSessionState): WorkbenchSessionState {
	return {
		...state,
		// 重启后旧进程的模型流和审批回调都不可恢复。后台任务另由 TaskManager 核对。
		messages: state.messages.map((message) =>
			message.status === 'streaming'
				? { ...message, status: 'stopped', content: message.content || '回复因窗口重载中断。' }
				: message,
		),
		tools: state.tools.map((tool) =>
			tool.status === 'running' || tool.status === 'pending_approval'
				? {
						...tool,
						status: 'error',
						resultView: { type: 'text', text: '窗口重载，执行结果未确认。' },
					}
				: tool,
		),
	};
}

export class WorkbenchSessionStore {
	private latest?: WorkbenchSessionState;
	private pending?: WorkbenchSessionState;
	private timer?: ReturnType<typeof setTimeout>;
	private write: Promise<void> = Promise.resolve();

	constructor(
		private readonly storage: Pick<Memento, 'get' | 'update'>,
		private readonly onError: () => void,
	) {}

	load() {
		const stored = this.storage.get<WorkbenchSessionState>(storageKey);
		if (stored?.version !== 1 || !stored.conversationId) return undefined;
		return restoreSession(stored);
	}

	schedule(state: WorkbenchSessionState) {
		if (!this.latest && !state.messages.length) return;
		if (
			this.latest?.messages === state.messages &&
			this.latest.history === state.history &&
			this.latest.tools === state.tools &&
			this.latest.contexts === state.contexts
		)
			return;
		this.latest = state;
		this.pending = state;
		this.timer ??= setTimeout(() => void this.flush(), 500);
	}

	flush(): Promise<void> {
		clearTimeout(this.timer);
		this.timer = undefined;
		const snapshot = this.pending;
		this.pending = undefined;
		if (snapshot) {
			this.write = this.write.then(async () => {
				try {
					await this.storage.update(storageKey, snapshot);
				} catch {
					if (this.latest === snapshot) this.latest = undefined;
					this.onError();
				}
			});
		}
		return this.write;
	}
}
