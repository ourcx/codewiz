import type { ExecutionPermissionMode } from '../../shared/execution-permissions.js';
import type {
	ChatAssistant,
	ChatParticipant,
	DiscussionRounds,
} from '../../shared/agent-routing.js';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import clsx from 'clsx';

import { useExtensionMessage } from '../hooks/use-extension-message';
import { ComposerPanel } from './components/composer-panel';
import { HeroSection } from './components/hero-section';
import { QuickActionList } from './components/quick-action-list';
import { ToolPanel } from './components/tool-panel';
import { TopBar } from './components/top-bar';
import { quickActions } from './config';
import styles from './style.module.css';
import { SettingsPage } from '../setting';
import { CheckpointPanel } from './components/checkpoint-panel';
import { Button } from '../components/Button';
import { TaskCard } from './components/task-card';

export function HomePage() {
	// 首页和设置页共享同一份扩展侧状态，这里只负责根据 activePage 切换视图。
	const {
		state,
		error,
		navigate,
		saveSettings,
		sendChat,
		stopChat,
		concludeDiscussion,
		approveToolCall,
		denyToolCall,
		rollbackCheckpoint,
		cancelTask,
		respondTaskApproval,
		reconcileTask,
		explainTask,
		reviewTask,
		openTaskDiff,
		addEditorContext,
		clearEditorContext,
		removeEditorContext,
		openWorkbench,
		consumeComposerDraft,
		cancelWorkItemContinuation,
	} = useExtensionMessage();
	const [view, setView] = useState<'chat' | 'tasks'>('chat');
	const [draft, setDraft] = useState<{ text: string; append?: boolean }>();
	const clearDraft = useCallback(() => setDraft(undefined), []);
	const [sidebarExpanded, setSidebarExpanded] = useState(false);
	const handledDraft = useRef<string>(undefined);
	const compactChat = Boolean(state.readerInWorkbench && !sidebarExpanded);
	const incomingDraft = state.composerDraft;
	useEffect(() => {
		if (state.workItemContinuation) setView('chat');
	}, [state.workItemContinuation]);
	useEffect(() => {
		if (!incomingDraft || handledDraft.current === incomingDraft.id) return;
		handledDraft.current = incomingDraft.id;
		setView('chat');
		setDraft({ text: incomingDraft.text, append: true });
		consumeComposerDraft(incomingDraft.id);
	}, [incomingDraft, consumeComposerDraft]);

	const chatViewport = useRef<HTMLElement>(null);
	const stickToEnd = useRef(true);
	const send = useCallback(
		(
			message: string,
			participants: ChatParticipant[],
			permissionMode?: ExecutionPermissionMode,
			leadAgent?: ChatAssistant,
			discussionRounds?: DiscussionRounds,
		) => {
			stickToEnd.current = true;
			sendChat(message, participants, permissionMode, leadAgent, discussionRounds);
		},
		[sendChat],
	);
	useLayoutEffect(() => {
		const viewport = chatViewport.current;
		if (view === 'chat' && viewport && stickToEnd.current) {
			viewport.scrollTop = viewport.scrollHeight;
		}
	}, [view, state.chat.messages, state.tools.executions]);

	const configuredAssistantLabel =
		state.llm.settings.providerId !== 'google' && state.llm.settings.model
			? state.llm.provider.label
			: undefined;
	// 有消息后首页从“欢迎页”切换成“对话页”，把历史记录展示出来。
	const hasMessages = state.chat.messages.length > 0;
	// 工具调用也算对话流的一部分：只要出现过 execution，就把消息区切到“对话态”。
	const hasToolActivity = state.tools.executions.length > 0;
	const newestMessages = state.chat.messages.slice().reverse();
	const latestUser = newestMessages.find((item) => item.role === 'user');
	const latestReply = newestMessages.find(
		(item) =>
			item.role === 'assistant' &&
			(!latestUser ||
				(item.originMessageId
					? item.originMessageId === latestUser.id
					: item.createdAt >= latestUser.createdAt)),
	);

	const activeTasks = state.tasks.filter(
		(task) => !['completed', 'failed', 'cancelled'].includes(task.status),
	);
	const attentionCount = activeTasks.filter(
		(task) => task.pendingApprovals.length > 0 || task.status === 'pending_reconcile',
	).length;
	const hasTasks = state.tasks.length > 0;
	const orderedTasks = [
		...activeTasks,
		...state.tasks.filter((task) => !activeTasks.includes(task)),
	];
	// 把聊天消息和工具调用收敛成一个统一时间线，这样工具卡片会直接出现在对话流里。
	const timelineItems = [
		...state.chat.messages.map((item) => ({ kind: 'message' as const, item })),
		...state.tools.executions.map((item) => ({ kind: 'tool' as const, item })),
		...state.checkpoints
			.filter((checkpoint) => checkpoint.status === 'ready' || checkpoint.status === 'unavailable')
			.map((item) => ({ kind: 'checkpoint' as const, item })),
	].sort((left, right) => {
		const byTime = left.item.createdAt - right.item.createdAt;
		if (byTime !== 0) {
			return byTime;
		}
		// checkpoint 在对应 user 消息前创建；同一毫秒时仍要稳定排在该轮消息之前。
		return left.kind === 'checkpoint' ? -1 : right.kind === 'checkpoint' ? 1 : 0;
	});

	if (state.activePage === 'settings') {
		return (
			<div className={styles.page}>
				<div className={styles.pageShell}>
					<main className={styles.settingsViewport}>
						<SettingsPage
							viewModel={state.llm}
							agentModels={state.agentModels ?? {}}
							onSave={(settings) => {
								saveSettings(settings);
								navigate('home');
							}}
						/>
					</main>
				</div>
			</div>
		);
	}

	return (
		<div className={styles.page}>
			<div className={styles.pageShell}>
				<div className={styles.fixedTop}>
					<TopBar
						view={view}
						onView={setView}
						activeCount={activeTasks.length}
						attentionCount={attentionCount}
						onSettings={() => navigate('settings')}
						onWorkbench={() => openWorkbench(view === 'tasks' ? 'artifacts' : undefined)}
					/>
				</div>
				{view === 'tasks' ? (
					<main className={styles.taskViewport} tabIndex={0} aria-label="任务列表">
						<section className={styles.taskCardList} aria-label="执行任务">
							<div className={styles.taskPageHeading}>
								<h1>执行任务</h1>
								{hasTasks && (
									<span>
										{activeTasks.length} 进行中 · {state.tasks.length - activeTasks.length} 已结束
									</span>
								)}
							</div>
							{orderedTasks.map((task) => (
								<TaskCard
									key={task.taskId}
									task={task}
									onCancel={cancelTask}
									onRespondApproval={respondTaskApproval}
									onReconcile={reconcileTask}
									onExplain={(taskId) => {
										stickToEnd.current = true;
										setView('chat');
										explainTask(taskId);
									}}
									explainDisabled={state.chat.isStreaming}
									onReview={reviewTask}
									onOpenDiff={openTaskDiff}
								/>
							))}
							{!hasTasks && (
								<div className={styles.emptyTasks}>
									<strong>还没有执行任务</strong>
									<p>在对话中说明要做什么，再选执行方式。</p>
									<Button className={styles.secondaryButton} onClick={() => setView('chat')}>
										返回对话
									</Button>
								</div>
							)}
							{error && (
								<p className={styles.errorBanner} role="alert">
									{error}
								</p>
							)}
						</section>
					</main>
				) : null}
				<main
					ref={chatViewport}
					hidden={view !== 'chat'}
					tabIndex={0}
					aria-label="对话内容"
					className={clsx(
						styles.mainViewport,
						(hasMessages || hasToolActivity) && styles.mainViewportChat,
					)}
					onScroll={(event) => {
						const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
						stickToEnd.current = scrollHeight - scrollTop - clientHeight < 48;
					}}
				>
					<div className={clsx(styles.mainContent, hasMessages && styles.mainContentChat)}>
						{!hasMessages ? <HeroSection /> : null}
						{!hasMessages ? (
							<QuickActionList actions={quickActions} onChoose={(text) => setDraft({ text })} />
						) : null}

						{compactChat && hasMessages && (
							<section className={styles.sidebarReaderSummary} aria-label="当前对话状态">
								<strong>{latestUser?.content}</strong>
								<span>
									{[
										latestReply?.participant,
										latestReply?.discussionLabel,
										state.chat.isStreaming
											? '进行中'
											: latestReply?.status === 'error'
												? '有错误'
												: latestReply?.status === 'stopped'
													? '已停止'
													: latestReply
														? '已回复'
														: '等待回复',
									]
										.filter(Boolean)
										.join(' · ')}
								</span>
								<div>
									<Button
										className={styles.secondaryButton}
										onClick={() => openWorkbench('sessions')}
									>
										在工作台阅读
									</Button>
									<Button className={styles.toolbarButton} onClick={() => setSidebarExpanded(true)}>
										在侧栏展开
									</Button>
								</div>
							</section>
						)}
						{state.readerInWorkbench && sidebarExpanded && hasMessages && (
							<Button className={styles.toolbarButton} onClick={() => setSidebarExpanded(false)}>
								收起侧栏正文
							</Button>
						)}
						{hasMessages || hasToolActivity ? (
							// 这里直接消费扩展侧下发的 chat.messages。
							// 扩展侧每收到一段 text_delta 或一次工具状态变更，就会整包刷新一次 state。
							// 页面只负责把 message/tool 两类项按 createdAt 混排出来。
							<section className={styles.messageList} aria-label="对话记录">
								{timelineItems
									.filter(
										(item) =>
											!compactChat ||
											(item.kind === 'tool' && item.item.status === 'pending_approval'),
									)
									.map((timelineItem) =>
										timelineItem.kind === 'checkpoint' ? (
											// 检查点消息在对话流里展示为“检查点”卡片。
											<CheckpointPanel
												key={timelineItem.item.id}
												checkpoint={timelineItem.item}
												disabled={state.chat.isStreaming}
												onRollback={rollbackCheckpoint}
											/>
										) : timelineItem.kind === 'message' ? (
											// 消息
											<article
												key={timelineItem.item.id}
												className={clsx(
													styles.messageBubble,
													timelineItem.item.role === 'user'
														? styles.messageBubbleUser
														: styles.messageBubbleAssistant,
													timelineItem.item.status === 'error' && styles.messageBubbleError,
												)}
											>
												{timelineItem.item.role !== 'user' && (
													<div
														className={clsx(
															styles.messageMeta,
															timelineItem.item.role === 'assistant' && styles.messageMetaAssistant,
														)}
													>
														<span className={styles.messageRole}>
															{timelineItem.item.participant ?? 'CodeWiz'}
														</span>
														{timelineItem.item.model ? (
															<span className={styles.messageModel}>{timelineItem.item.model}</span>
														) : null}
														{timelineItem.item.discussionLabel && (
															<span className={styles.messageModel}>
																{timelineItem.item.discussionLabel}
															</span>
														)}
														{timelineItem.item.status === 'streaming' ? (
															<span className={styles.messageStreaming}>生成中...</span>
														) : null}
													</div>
												)}
												<p
													className={clsx(
														styles.messageText,
														timelineItem.item.role === 'user' && styles.messageContentUser,
														timelineItem.item.role === 'assistant' &&
															styles.messageContentAssistant,
													)}
												>
													{timelineItem.item.content}
												</p>
											</article>
										) : (
											// 工具调用
											<ToolPanel
												key={timelineItem.item.id}
												execution={timelineItem.item}
												approval={state.tools.pendingApprovals.find(
													(approval) => approval.id === timelineItem.item.id,
												)}
												onApprove={(requestId) => {
													approveToolCall(requestId);
												}}
												onDeny={(requestId) => {
													denyToolCall(requestId);
												}}
											/>
										),
									)}
							</section>
						) : null}
						{error ? (
							<p className={styles.errorBanner} role="alert">
								{error}
							</p>
						) : null}
					</div>
				</main>
				<div className={styles.fixedBottom} hidden={view !== 'chat'}>
					{state.workItemContinuation && (
						<div className={styles.workItemContinuation}>
							<span title={state.workItemContinuation}>继续 · {state.workItemContinuation}</span>
							<Button onClick={cancelWorkItemContinuation}>退出接力</Button>
						</div>
					)}
					<ComposerPanel
						configuredAssistantLabel={configuredAssistantLabel}
						agentModels={state.agentModels ?? {}}
						defaults={state.llm.settings.agentDefaults}
						defaultPermissionMode={state.llm.settings.terminalSettings?.permissionMode}
						hasMessages={hasMessages}
						isStreaming={state.chat.isStreaming}
						draft={draft}
						onDraftApplied={clearDraft}
						context={state.contextMessage}
						onAddContext={addEditorContext}
						onClearContext={() => {
							const latest = state.editorContexts?.at(-1);
							if (latest) removeEditorContext(latest.id);
							else clearEditorContext();
						}}
						contextCount={state.editorContexts?.length ?? 0}
						onManageContexts={() => openWorkbench('context')}
						onSend={send}
						onStop={stopChat}
						onConclude={state.chat.canConcludeDiscussion ? concludeDiscussion : undefined}
					/>
				</div>
			</div>
		</div>
	);
}
