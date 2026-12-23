import { expect, it, vi } from 'vitest';
import { WorkbenchSessionStore, type WorkbenchSessionState } from '../workbench/session-store.js';
import type { TaskCardState } from '../shared/webview.js';
import {
	listWorkbenchSessions,
	presentWorkbenchSession,
} from '../webview/workbench/session-state.js';

it('restores one work item with frozen unsaved content and marks interrupted work without replaying it', async () => {
	const persisted = new Map<string, unknown>();
	const storage = {
		get<T>(key: string, defaultValue?: T): T {
			return (persisted.get(key) ?? defaultValue) as T;
		},
		update: vi.fn(async (key: string, value: unknown) => {
			persisted.set(key, structuredClone(value));
		}),
	};
	const snapshot: WorkbenchSessionState = {
		version: 1,
		conversationId: 'conversation',
		messages: [
			{ id: 'discussion', role: 'user', content: '先讨论', createdAt: 1 },
			{
				id: 'plan',
				role: 'assistant',
				content: '初步方案',
				participant: 'Gemini',
				status: 'done',
				createdAt: 2,
				originMessageId: 'discussion',
			},
			{
				id: 'implementation',
				workItemId: 'discussion',
				role: 'user',
				content: '照这个改',
				createdAt: 3,
			},
			{
				id: 'stream',
				role: 'assistant',
				content: '已开始',
				status: 'streaming',
				createdAt: 4,
				originMessageId: 'implementation',
			},
		],
		history: [{ role: 'user', content: '先讨论' }],
		tools: [
			{
				id: 'approval',
				originMessageId: 'implementation',
				status: 'pending_approval',
				createdAt: 5,
				category: 'terminal',
				toolName: 'terminal',
				argsPreview: '',
			},
		],
		contexts: {
			discussion: {
				attachments: [
					{
						id: 'original-selection',
						title: '代码选区',
						type: 'selectedCode',
						fileName: '/project/example.ts',
						language: 'typescript',
						content: 'buffer version',
						dirty: true,
						truncated: false,
						lineStart: 4,
						lineEnd: 4,
					},
				],
				discussion: {
					prompt: '先讨论',
					round: 2,
					phase: 'synthesis',
					notes: [{ id: 'Gemini', text: '建议' }],
					attachments: [],
				},
			},
			implementation: { attachments: [] },
		},
	};
	const writer = new WorkbenchSessionStore(storage, vi.fn());
	writer.schedule(snapshot);
	writer.schedule(snapshot);
	await writer.flush();
	expect(storage.update).toHaveBeenCalledTimes(1);

	const recovered = new WorkbenchSessionStore(storage, vi.fn()).load()!;
	expect(recovered.conversationId).toBe(snapshot.conversationId);
	expect(recovered.contexts.discussion.attachments[0].content).toBe('buffer version');
	expect(recovered.contexts.discussion.discussion?.notes[0].text).toBe('建议');
	expect(recovered.messages.at(-1)?.status).toBe('stopped');
	expect(recovered.tools[0]).toMatchObject({ status: 'error', resultView: { type: 'text' } });
	expect(snapshot.messages.at(-1)?.status).toBe('streaming');

	const task = {
		taskId: 'implementation-task',
		originMessageId: 'implementation',
		status: 'pending_reconcile',
		pendingApprovals: [],
	} as unknown as TaskCardState;
	const sessions = listWorkbenchSessions({
		conversation: { messages: recovered.messages },
		tools: { pendingApprovals: [], executions: recovered.tools },
		editorContexts: [],
		tasks: [task],
	});
	expect(sessions).toHaveLength(1);
	expect(sessions[0].turns.map(({ id }) => id)).toEqual(['discussion', 'implementation']);
	expect(sessions[0].tasks).toEqual([task]);
	expect(presentWorkbenchSession(sessions[0]).status).toBe('有错误');
});
