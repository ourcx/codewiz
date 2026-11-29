import { Button } from '../../components/Button';
import type { WebviewState } from '../../types';
import { HistoryIcon } from './icons';
import styles from '../style.module.css';

type CheckpointPanelProps = {
	checkpoint: WebviewState['checkpoints'][number];
	disabled: boolean;
	onRollback: (checkpointId: string) => void;
};

export function CheckpointPanel({ checkpoint, disabled, onRollback }: CheckpointPanelProps) {
	const available = checkpoint.status === 'ready';
	const time = new Date(checkpoint.createdAt).toLocaleTimeString([], {
		hour: '2-digit',
		minute: '2-digit',
	});
	const coverage =
		checkpoint.backend === 'git'
			? checkpoint.protectedEntries > 0
				? `Git + ${checkpoint.protectedEntries} 个 ignored 条目`
				: 'Git 工作树'
			: `${checkpoint.protectedEntries} 个工作区条目`;
	const detail =
		checkpoint.status === 'unavailable'
			? checkpoint.reason || '本轮无法创建完整快照'
			: checkpoint.excludedRoots.length > 0
				? `${coverage}，不含 ${checkpoint.excludedRoots.join('、')}`
				: coverage;

	return (
		<article
			className={`${styles.checkpointTurn} ${
				available ? styles.checkpointTurnReady : styles.checkpointTurnUnavailable
			}`}
			aria-label={`恢复点 ${checkpoint.label || time}`}
		>
			<div className={styles.checkpointRailIcon} aria-hidden="true">
				<HistoryIcon className={styles.checkpointIcon} />
			</div>
			<div className={styles.checkpointContent}>
				<div className={styles.checkpointHeading}>
					<span className={styles.checkpointTime}>{time}</span>
					<span className={styles.checkpointLabel}>{checkpoint.label || '未命名对话'}</span>
				</div>
				<span className={styles.checkpointDetail} title={detail}>
					{available ? detail : `快照不可用：${detail}`}
				</span>
			</div>
			{available ? (
				<Button
					className={styles.checkpointRestoreButton}
					disabled={disabled}
					title="恢复到本轮开始前"
					onClick={() => onRollback(checkpoint.id)}
				>
					<HistoryIcon className={styles.checkpointRestoreIcon} />
					<span>恢复</span>
				</Button>
			) : null}
		</article>
	);
}
