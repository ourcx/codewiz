import type { SidebarContextMessage } from '../../../shared/webview';
import { Button } from '../../components/Button';
import styles from '../style.module.css';

type ContextPreviewProps = {
	message: SidebarContextMessage;
	onRemove: () => void;
};

export function ContextPreview({ message, onRemove }: ContextPreviewProps) {
	const fileName = message.fileName.split(/[\\/]/).at(-1) || message.fileName;
	const previewLimit = 800;
	return (
		<div className={styles.composerContext}>
			<details>
				<summary title={message.fileName}>
					<span>{message.title}</span>
					<strong>{fileName}</strong>
				</summary>
				<pre>
					{message.content.slice(0, previewLimit)}
					{message.content.length > previewLimit ? '…' : ''}
				</pre>
			</details>
			<Button
				className={styles.contextRemoveButton}
				onClick={onRemove}
				aria-label="移除上下文"
				title="移除上下文"
			>
				×
			</Button>
		</div>
	);
}
