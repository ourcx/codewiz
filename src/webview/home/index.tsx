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
	const { state, error, navigate, saveSettings } = useExtensionMessage();
	const modelOptions = state.llm.modelOptions;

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
					<div className={styles.mainContent}>
						<HeroSection />
						<QuickActionList actions={quickActions} />
						<ContextPreview message={state.contextMessage} />
						{error ? <p className={styles.errorBanner}>{error}</p> : null}
					</div>
				</main>
				<div className={styles.fixedBottom}>
					<ComposerPanel
						modeOptions={modeOptions}
						modelOptions={modelOptions}
						shortcutActions={shortcutActions}
					/>
				</div>
			</div>
		</div>
	);
}
