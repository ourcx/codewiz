import type { SidebarMessage } from '../../types';
import styles from '../style.module.css';

type ContextPreviewProps = {
	message: SidebarMessage | null;
};

function baseName(fileName: string) {
	const parts = fileName.split(/[\\/]/);
	return parts[parts.length - 1] || fileName;
}

function summarize(content: string) {
	const normalized = content.trim().replace(/\s+/g, ' ');
	if (!normalized) {
		return '内容为空，后续可以补充成更细的上下文摘要逻辑。';
	}

	return normalized.length > 140 ? `${normalized.slice(0, 140)}...` : normalized;
}

export function ContextPreview({ message }: ContextPreviewProps) {
	return (
		<section className={styles.contextSection} aria-labelledby="history-preview-title">
			<div className={styles.contextCard}>
				{message ? (
					<>
						<div className={styles.contextMeta}>
							<span className={styles.contextBadge}>{message.title}</span>
							<span className={styles.contextMetaText}>{baseName(message.fileName)}</span>
							<span className={styles.contextMetaText}>{message.language}</span>
						</div>
						<p className={styles.contextSummary}>{summarize(message.content)}</p>
					</>
				) : (
					<p className={styles.contextEmpty}>
						当前还没有历史记录。后续这里可以展示最近会话、执行过的任务和常用入口。
					</p>
				)}
			</div>
		</section>
	);
}