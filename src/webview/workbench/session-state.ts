import type { ChatMessageState, TaskCardState, ToolExecutionState } from '../../shared/webview.js';
import type { WorkbenchSnapshot } from '../../shared/workbench.js';

export type WorkbenchSession = {
	request: ChatMessageState;
	turns: ChatMessageState[];
	messages: ChatMessageState[];
	tools: ToolExecutionState[];
	tasks: TaskCardState[];
};

export function listWorkbenchSessions({ conversation, tools, tasks }: WorkbenchSnapshot) {
	const sessions = new Map<string, WorkbenchSession>();
	const turns = new Map<string, WorkbenchSession>();
	let current: WorkbenchSession | undefined;
	for (const message of conversation?.messages ?? []) {
		if (message.role === 'user') {
			const parent = message.workItemId ? sessions.get(message.workItemId) : undefined;
			current = parent ?? { request: message, turns: [], messages: [], tools: [], tasks: [] };
			current.turns.push(message);
			turns.set(message.id, current);
			if (parent) parent.messages.push(message);
			else sessions.set(message.id, current);
		} else {
			const session = message.originMessageId ? turns.get(message.originMessageId) : current;
			session?.messages.push(message);
		}
	}
	for (const tool of tools.executions) {
		if (tool.originMessageId) turns.get(tool.originMessageId)?.tools.push(tool);
	}
	for (const task of tasks) {
		if (task.originMessageId) {
			// 独立验收通过原任务归档，保留原任务和验收任务各自的进度。
			turns.get(task.originMessageId)?.tasks.push(task);
		}
	}
	return [...sessions.values()].sort(
		(a, b) => b.turns.at(-1)!.createdAt - a.turns.at(-1)!.createdAt,
	);
}

export function presentWorkbenchSession(session: WorkbenchSession, activeMessageId?: string) {
	const { request, turns, messages, tools, tasks } = session;
	const latest = turns.at(-1);
	const replies =
		turns.length === 1
			? messages
			: messages.filter(
					(message) => message.role === 'assistant' && message.originMessageId === latest?.id,
				);
	const recentTools =
		turns.length === 1 ? tools : tools.filter((tool) => tool.originMessageId === latest?.id);
	const pending =
		tools.some((tool) => tool.status === 'pending_approval') ||
		tasks.some((task) => task.pendingApprovals.length > 0);
	const failed =
		replies.some((message) => message.status === 'error') ||
		recentTools.some((tool) => tool.status === 'error') ||
		tasks.some((task) => task.status === 'failed' || task.status === 'pending_reconcile');
	const denied = recentTools.some((tool) => tool.status === 'denied');
	const stopped =
		request.status === 'stopped' ||
		replies.some((message) => message.status === 'stopped') ||
		tasks.some((task) => task.status === 'cancelled');
	const running =
		turns.some(({ id }) => id === activeMessageId) ||
		replies.some((message) => message.status === 'streaming') ||
		tools.some((tool) => tool.status === 'running') ||
		tasks.some(
			(task) =>
				task.status === 'registered' ||
				task.status === 'starting' ||
				task.status === 'running' ||
				task.status === 'cancelling',
		);
	const status = pending
		? '待审批'
		: running
			? '进行中'
			: failed
				? '有错误'
				: stopped
					? '已停止'
					: denied
						? '已拒绝'
						: replies.length || recentTools.length || tasks.length
							? '已完成'
							: '暂无回复';

	const summary =
		!running && !stopped
			? replies
					.filter(
						({ discussionLabel, status, content }) =>
							(discussionLabel === '讨论纪要' || discussionLabel === '综合结论') &&
							status === 'done' &&
							content.trim(),
					)
					.at(-1)
			: undefined;
	if (summary)
		return {
			status,
			final: [summary],
			process: messages.filter(({ id }) => id !== summary.id),
			collapseProcess: !pending && !failed && !denied,
		};

	const last = replies.at(-1);
	if (pending || running || failed || stopped || denied || !last?.content.trim()) {
		return { status, final: [], process: messages, collapseProcess: false };
	}
	const lastToolTime = recentTools.reduce((latest, tool) => Math.max(latest, tool.createdAt), 0);
	// 一轮必须先有工具之后的正文才折叠，避免把以工具结尾的回复误显示成最终结论。
	if (last.createdAt <= lastToolTime)
		return { status, final: [], process: messages, collapseProcess: false };
	const tail = last.discussionLabel
		? replies.filter(
				(message) =>
					message.discussionLabel === last.discussionLabel && message.createdAt > lastToolTime,
			)
		: replies.filter((message) => message.createdAt > lastToolTime);
	const finalIds = new Set(tail.map(({ id }) => id));
	return {
		status,
		final: tail,
		process: messages.filter(({ id }) => !finalIds.has(id)),
		collapseProcess: true,
	};
}
