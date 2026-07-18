import type { HeaderAction } from '../config';
import styles from '../style.module.css';
import { HistoryIcon, PlusIcon, SettingsIcon } from './icons';

type TopBarProps = {
	actions: HeaderAction[];
};

const iconMap = {
	'new-chat': PlusIcon,
	history: HistoryIcon,
	settings: SettingsIcon,
} as const;

export function TopBar({ actions }: TopBarProps) {
	return (
		<header className={styles.topBar}>
			<nav className={styles.toolbar} aria-label="首页工具栏">
				{actions.map((action) => {
					const Icon = iconMap[action.id as keyof typeof iconMap];
					return (
						<button
							key={action.id}
							type="button"
							className={styles.toolbarButton}
							title={action.description}
						>
							<Icon className={styles.toolbarIcon} />
						</button>
					);
				})}
			</nav>
		</header>
	);
}