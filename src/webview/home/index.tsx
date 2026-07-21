import clsx from 'clsx';

import { useExtensionMessage } from '../hooks/use-extension-message';
import { ComposerPanel } from './components/composer-panel';
import { ContextPreview } from './components/context-preview';
import { HeroSection } from './components/hero-section';
import { QuickActionList } from './components/quick-action-list';
import { SettingsPage } from './components/settings-page';
import { TopBar } from './components/top-bar';
import { headerActions, modeOptions, quickActions, shortcutActions } from './config';
import styles from './style.module.css';

export function HomePage() {
	// 首页和设置页共享同一份扩展侧状态，这里只负责根据 activePage 切换视图。
	const { state, error, navigate, saveSettings, sendChat, stopChat } = useExtensionMessage();
	const modelOptions = state.llm.modelOptions;
	// 有消息后首页从“欢迎页”切换成“对话页”，把历史记录展示出来。
	const hasMessages = state.chat.messages.length > 0;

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
				<main className={styles.mainViewport}>
					<div className={clsx(styles.mainContent, hasMessages && styles.mainContentChat)}>
						{!hasMessages ? <HeroSection /> : null}
						{!hasMessages ? <QuickActionList actions={quickActions} /> : null}
						<ContextPreview message={state.contextMessage} />
						{hasMessages ? (
							// 这里直接消费扩展侧下发的 chat.messages。
							// 扩展侧每收到一段 text_delta，就会整包刷新一次 state，因此页面天然具备流式更新效果。
							<section className={styles.messageList} aria-label="对话记录">
								{state.chat.messages.map((message) => (
									<article
										key={message.id}
										className={clsx(
											styles.messageBubble,
											message.role === 'user'
												? styles.messageBubbleUser
												: styles.messageBubbleAssistant,
											message.status === 'error' && styles.messageBubbleError,
										)}
									>
										{message.role !== 'user' && (
											<div
												className={clsx(
													styles.messageMeta,
													message.role === 'assistant' && styles.messageMetaAssistant,
												)}
											>
												<span className={styles.messageRole}>CodeWiz</span>
												{message.model ? (
													<span className={styles.messageModel}>{message.model}</span>
												) : null}
												{message.status === 'streaming' ? (
													<span className={styles.messageStreaming}>生成中...</span>
												) : null}
											</div>
										)}
										<p
											className={clsx(
												styles.messageText,
												message.role === 'user' && styles.messageContentUser,
												message.role === 'assistant' && styles.messageContentAssistant,
											)}
										>
											{message.content}
										</p>
									</article>
								))}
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
