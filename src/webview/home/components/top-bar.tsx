import { Button } from '../../components/Button';
import styles from '../style.module.css';
import { SettingsIcon } from './icons';

type TopBarProps = {
	view: 'chat' | 'tasks';
	onView: (view: 'chat' | 'tasks') => void;
	activeCount: number;
	attentionCount: number;
	onSettings: () => void;
	onWorkbench: () => void;
};

export function TopBar({
	view,
	onView,
	activeCount,
	attentionCount,
	onSettings,
	onWorkbench,
}: TopBarProps) {
	return (
		<header className={styles.topBar}>
			<nav className={styles.workspaceNav} aria-label="CodeWiz 工作区">
				<Button
					className={styles.navButton}
					aria-pressed={view === 'chat'}
					onClick={() => onView('chat')}
				>
					对话
				</Button>
				<Button
					className={styles.navButton}
					aria-pressed={view === 'tasks'}
					onClick={() => onView('tasks')}
				>
					任务
					{activeCount > 0 && (
						<span
							className={styles.navCount}
							data-attention={attentionCount > 0}
							aria-label={
								attentionCount ? `${attentionCount} 个任务需要处理` : `${activeCount} 个进行中任务`
							}
						>
							{attentionCount || activeCount}
						</span>
					)}
				</Button>
			</nav>
			<div className={styles.topBarActions}>
				<Button
					className={styles.toolbarButton}
					title="打开工作台"
					aria-label="打开工作台"
					onClick={onWorkbench}
				>
					<svg
						className={styles.toolbarIcon}
						viewBox="0 0 20 20"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.5"
						aria-hidden="true"
					>
						<rect x="3" y="4" width="14" height="12" rx="1.5" />
						<path d="M8 4v12m2.5-8h4m-4 4h4" />
					</svg>
				</Button>
				<Button
					className={styles.toolbarButton}
					title="设置"
					aria-label="设置"
					onClick={onSettings}
				>
					<SettingsIcon className={styles.toolbarIcon} />
				</Button>
			</div>
		</header>
	);
}
