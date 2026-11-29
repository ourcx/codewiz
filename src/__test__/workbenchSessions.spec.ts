import { describe, expect, it } from 'vitest';
import {
	listWorkbenchSessions,
	presentWorkbenchSession,
} from '../webview/workbench/session-state.js';
import type { WorkbenchSnapshot } from '../shared/workbench.js';
import type { ChatMessageState, ToolExecutionState } from '../shared/webview.js';

const entry = (
	id: string,
	role: ChatMessageState['role'],
	createdAt: number,
	fields: Partial<ChatMessageState> = {},
): ChatMessageState => ({ id, role, content: id, createdAt, status: 'done', ...fields });
const tool = (status: ToolExecutionState['status']): ToolExecutionState => ({
	id: 'tool',
	toolName: 'test',
	category: 'terminal',
	status,
	argsPreview: '',
	createdAt: 3,
	originMessageId: 'question',
});
const snapshot = (status: ToolExecutionState['status'] = 'done'): WorkbenchSnapshot => ({
	conversation: {
		messages: [
			entry('question', 'user', 1),
			entry('process', 'assistant', 2),
			entry('final', 'assistant', 4),
			entry('next-question', 'user', 5),
			entry('late', 'assistant', 6, { originMessageId: 'question' }),
		],
	},
	editorContexts: [],
	tasks: [],
	tools: { executions: [tool(status)], pendingApprovals: [] },
});

describe('workbench session presentation', () => {
	it('assigns late output by turn ID and only folds process before final text', () => {
		const [next, current] = listWorkbenchSessions(snapshot());
		expect(next.messages).toEqual([]);
		expect(current.tools.map(({ id }) => id)).toEqual(['tool']);
		const result = presentWorkbenchSession(current);
		expect(result.final.map(({ id }) => id)).toEqual(['final', 'late']);
		expect(result.process.map(({ id }) => id)).toEqual(['process']);
	});

	it('keeps active, failed, rejected, stopped and approval-required turns expanded', () => {
		const [, pending] = listWorkbenchSessions(snapshot('pending_approval'));
		expect(presentWorkbenchSession(pending)).toMatchObject({ status: '待审批', final: [] });
		const [, current] = listWorkbenchSessions(snapshot());
		expect(presentWorkbenchSession(current, 'question')).toMatchObject({
			status: '进行中',
			final: [],
		});
		for (const status of ['error', 'denied'] as const) {
			const [, exception] = listWorkbenchSessions(snapshot(status));
			expect(presentWorkbenchSession(exception).final).toEqual([]);
		}
		current.messages[1].status = 'stopped';
		expect(presentWorkbenchSession(current)).toMatchObject({ status: '已停止', final: [] });
	});

	it('keeps the whole final discussion round visible and keeps a tool-ending turn expanded', () => {
		const [, current] = listWorkbenchSessions(snapshot());
		current.tools = [];
		current.messages[0].discussionLabel = '独立意见';
		current.messages[1].discussionLabel = '交叉讨论 · 第 2 轮';
		current.messages[2].discussionLabel = '交叉讨论 · 第 2 轮';
		expect(presentWorkbenchSession(current).final.map(({ id }) => id)).toEqual(['final', 'late']);
		current.tools = [{ ...tool('done'), createdAt: 7 }];
		expect(presentWorkbenchSession(current).final).toEqual([]);
	});
});
