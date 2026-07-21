import clsx from 'clsx';

import { useExtensionMessage } from '../hooks/use-extension-message';
import { ComposerPanel } from './components/composer-panel';
import { ContextPreview } from './components/context-preview';
import { HeroSection } from './components/hero-section';
import { QuickActionList } from './components/quick-action-list';
import { SettingsPage } from './components/settings-page';
import { ToolPanel } from './components/tool-panel';
import { TopBar } from './components/top-bar';
import { headerActions, modeOptions, quickActions, shortcutActions } from './config';
import styles from './style.module.css';

export function HomePage() {
	// 首页和设置页共享同一份扩展侧状态，这里只负责根据 activePage 切换视图。
	const {
		state,
		error,
		navigate,
		saveSettings,
		sendChat,
		stopChat,
		approveToolCall,
		denyToolCall,
	} = useExtensionMessage();
	const modelOptions = state.llm.modelOptions;
	// 有消息后首页从“欢迎页”切换成“对话页”，把历史记录展示出来。
	const hasMessages = state.chat.messages.length > 0;
	// 工具调用也算对话流的一部分：只要出现过 execution，就把消息区切到“对话态”。
	const hasToolActivity = state.tools.executions.length > 0;
	// 把聊天消息和工具调用收敛成一个统一时间线，这样工具卡片会直接出现在对话流里。
	const timelineItems = [...state.chat.messages, ...state.tools.executions]
		.map((item) =>
			'role' in item
				? { kind: 'message' as const, item }
				: {
						kind: 'tool' as const,
						item,
					},
		)
		.sort((left, right) => left.item.createdAt - right.item.createdAt);

	if (state.activePage === 'settings') {
		return (
			<div className={styles.page}>
				<div className={styles.pageShell}>
					<main className={styles.settingsViewport}>
						<SettingsPage
							viewModel={state.llm}
							onBack={() => {
								navigate('home');
							}}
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
						actions={headerActions}
						onAction={(actionId) => {
							// 当前只把设置按钮接到页面切换，其它按钮后续再补业务动作。
							if (actionId === 'settings') {
								navigate('settings');
							}
						}}
					/>
				</div>
				<main
					className={clsx(
						styles.mainViewport,
						(hasMessages || hasToolActivity) && styles.mainViewportChat,
					)}
				>
					<div className={clsx(styles.mainContent, hasMessages && styles.mainContentChat)}>
						{!hasMessages ? <HeroSection /> : null}
						{!hasMessages ? <QuickActionList actions={quickActions} /> : null}
						{!hasMessages && !hasToolActivity ? (
							<ContextPreview message={state.contextMessage} />
						) : null}
						{hasMessages || hasToolActivity ? (
							// 这里直接消费扩展侧下发的 chat.messages。
							// 扩展侧每收到一段 text_delta 或一次工具状态变更，就会整包刷新一次 state。
							// 页面只负责把 message/tool 两类项按 createdAt 混排出来。
							<section className={styles.messageList} aria-label="对话记录">
								{timelineItems.map((timelineItem) =>
									timelineItem.kind === 'message' ? (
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
													<span className={styles.messageRole}>CodeWiz</span>
													{timelineItem.item.model ? (
														<span className={styles.messageModel}>{timelineItem.item.model}</span>
													) : null}
													{timelineItem.item.status === 'streaming' ? (
														<span className={styles.messageStreaming}>生成中...</span>
													) : null}
												</div>
											)}
											<p
												className={clsx(
													styles.messageText,
													timelineItem.item.role === 'user' && styles.messageContentUser,
													timelineItem.item.role === 'assistant' && styles.messageContentAssistant,
												)}
											>
												{timelineItem.item.content}
											</p>
										</article>
									) : (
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
						{error ? <p className={styles.errorBanner}>{error}</p> : null}
					</div>
				</main>
				<div className={styles.fixedBottom}>
					<ComposerPanel
						modeOptions={modeOptions}
						modelOptions={modelOptions}
						shortcutActions={shortcutActions}
						initialModel={state.llm.settings.model}
						isStreaming={state.chat.isStreaming}
						onSend={(message, model) => {
							sendChat(message, model);
						}}
						onStop={() => {
							stopChat();
						}}
					/>
				</div>
			</div>
		</div>
	);
}
