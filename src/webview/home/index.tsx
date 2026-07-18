import { useExtensionMessage } from '../hooks/use-extension-message';
import { ComposerPanel } from './components/composer-panel';
import { ContextPreview } from './components/context-preview';
import { HeroSection } from './components/hero-section';
import { QuickActionList } from './components/quick-action-list';
import { TopBar } from './components/top-bar';
import { headerActions, modeOptions, modelOptions, quickActions, shortcutActions } from './config';
import styles from './style.module.css';

export function HomePage() {
	const message = useExtensionMessage();

	return (
		<div className={styles.page}>
			<div className={styles.pageShell}>
				<div className={styles.fixedTop}>
					<TopBar actions={headerActions} />
				</div>
				<main className={styles.mainViewport}>
					<div className={styles.mainContent}>
						<HeroSection />
						<QuickActionList actions={quickActions} />
						<ContextPreview message={message} />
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