import type { QuickAction } from '../config';
import { Button } from '../../components/Button';
import styles from '../style.module.css';

type QuickActionListProps = {
	actions: QuickAction[];
};

export function QuickActionList({ actions }: QuickActionListProps) {
	return (
		<section className={styles.quickActionSection} aria-labelledby="quick-action-title">
			<div className={styles.quickActionList}>
				{actions.map((action) => (
					<Button key={action.id} className={styles.quickActionButton}>
						<span className={styles.quickActionTitle}>{action.title}</span>
						<span className={styles.quickActionDescription}>{action.description}</span>
					</Button>
				))}
			</div>
		</section>
	);
}
