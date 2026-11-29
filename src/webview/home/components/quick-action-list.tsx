import type { QuickAction } from '../config';
import { Button } from '../../components/Button';
import styles from '../style.module.css';

type QuickActionListProps = {
	actions: QuickAction[];
	onChoose: (prompt: string) => void;
};

export function QuickActionList({ actions, onChoose }: QuickActionListProps) {
	return (
		<section className={styles.quickActionSection} aria-label="开始对话">
			<div className={styles.quickActionList}>
				{actions.map((action) => (
					<Button
						key={action.id}
						className={styles.quickActionButton}
						onClick={() => onChoose(action.prompt)}
					>
						<span className={styles.quickActionTitle}>{action.title}</span>
						<span className={styles.quickActionDescription}>{action.description}</span>
					</Button>
				))}
			</div>
		</section>
	);
}
