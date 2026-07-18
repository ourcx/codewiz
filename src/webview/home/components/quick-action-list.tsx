import type { QuickAction } from '../config';
import styles from '../style.module.css';

type QuickActionListProps = {
	actions: QuickAction[];
};

export function QuickActionList({ actions }: QuickActionListProps) {
	return (
		<section className={styles.quickActionSection} aria-labelledby="quick-action-title">
			<div className={styles.quickActionList}>
				{actions.map((action) => (
					<button key={action.id} type="button" className={styles.quickActionButton}>
						<span className={styles.quickActionTitle}>{action.title}</span>
						<span className={styles.quickActionDescription}>{action.description}</span>
					</button>
				))}
			</div>
		</section>
	);
}