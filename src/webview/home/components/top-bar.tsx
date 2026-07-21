import type { HeaderAction } from '../config';
import { Button } from '../../components/Button';
import styles from '../style.module.css';
import { HistoryIcon, PlusIcon, SettingsIcon } from './icons';

type TopBarProps = {
	actions: HeaderAction[];
	onAction?: (actionId: HeaderAction['id']) => void;
};

const iconMap = {
	'new-chat': PlusIcon,
	history: HistoryIcon,
	settings: SettingsIcon,
} as const;

export function TopBar({ actions, onAction }: TopBarProps) {
	return (
		<header className={styles.topBar}>
			<nav className={styles.toolbar} aria-label="首页工具栏">
				{actions.map((action) => {
					const Icon = iconMap[action.id as keyof typeof iconMap];
					return (
						<Button
							key={action.id}
							className={styles.toolbarButton}
							title={action.description}
							onClick={() => {
								onAction?.(action.id);
							}}
						>
							<Icon className={styles.toolbarIcon} />
						</Button>
					);
				})}
			</nav>
		</header>
	);
}
