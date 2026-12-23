import type React from 'react';
import clsx from 'clsx';
import { Badge, Button, type BadgeTone } from '../../components/index.js';
import type {
	PendingApprovalItem,
	ToolExecutionItem,
	ToolResultView,
} from '../../models/workbench.js';
import styles from './style.module.css';

export type ToolResultRenderer<K extends ToolResultView['type'] = ToolResultView['type']> = (
	view: Extract<ToolResultView, { type: K }>,
	execution: ToolExecutionItem,
) => React.ReactNode;

type AnyToolResultRenderer = (
	view: ToolResultView,
	execution: ToolExecutionItem,
) => React.ReactNode;

const rendererRegistry = new Map<string, AnyToolResultRenderer>();

export function registerToolResultRenderer<K extends ToolResultView['type']>(
	type: K,
	renderer: ToolResultRenderer<K>,
): void {
	rendererRegistry.set(type, renderer as unknown as AnyToolResultRenderer);
}

export function unregisterToolResultRenderer(type: ToolResultView['type']): void {
	rendererRegistry.delete(type);
}

export function getToolResultRenderer(
	type: ToolResultView['type'],
): AnyToolResultRenderer | undefined {
	return rendererRegistry.get(type);
}

function renderDefaultResult(view: ToolResultView, execution: ToolExecutionItem): React.ReactNode {
	switch (view.type) {
		case 'text':
			return <pre className={styles.pre}>{view.text}</pre>;
		case 'json':
			return <pre className={styles.pre}>{view.json}</pre>;
		case 'terminal': {
			const output = view.output ?? execution.liveOutput ?? '';
			return (
				<div className={styles.terminalBox}>
					<div className={styles.terminalMeta}>
						<span>$ {view.command}</span>
						<span>
							exit {view.exitCode}
							{view.timedOut ? ' · timeout' : ''}
							{view.truncated ? ' · truncated' : ''} · {view.cwd}
						</span>
					</div>
					{output ? <pre className={styles.terminalOutput}>{output}</pre> : null}
				</div>
			);
		}
		case 'image':
			return (
				<div className={styles.imageWrap}>
					<img className={styles.image} src={view.url} alt={view.alt ?? execution.toolName} />
					{view.width && view.height ? (
						<span className={styles.metaText}>
							{view.width} × {view.height}
							{view.mimeType ? ` · ${view.mimeType}` : ''}
						</span>
					) : null}
				</div>
			);
		case 'browser_snapshot':
			return (
				<div className={styles.imageWrap}>
					<div className={styles.snapshotHeader}>
						{view.title ? <strong>{view.title}</strong> : null}
						<span className={styles.metaText}>{view.url}</span>
					</div>
					{view.screenshotUrl ? (
						<img className={styles.image} src={view.screenshotUrl} alt={view.title ?? view.url} />
					) : null}
					<details className={styles.details} open={!view.screenshotUrl}>
						<summary>ARIA 页面快照</summary>
						<pre className={styles.pre}>{view.ariaTree}</pre>
					</details>
				</div>
			);
		case 'diff': {
			const lines = view.diff.split(/\r?\n/);
			return (
				<div className={styles.imageWrap}>
					{view.filePath ? <span className={styles.metaText}>{view.filePath}</span> : null}
					<div className={styles.diffContainer} role="region" aria-label="代码差异">
						{lines.map((line, index) => {
							const toneClass =
								line.startsWith('+') && !line.startsWith('+++')
									? styles.diffAdd
									: line.startsWith('-') && !line.startsWith('---')
										? styles.diffDel
										: line.startsWith('@@')
											? styles.diffHunk
											: undefined;
							return (
								<div key={index} className={clsx(styles.diffLine, toneClass)}>
									{line || ' '}
								</div>
							);
						})}
					</div>
				</div>
			);
		}
	}
}

const STATUS_META: Record<ToolExecutionItem['status'], { label: string; tone: BadgeTone }> = {
	pending_approval: { label: '待审批', tone: 'warning' },
	running: { label: '执行中', tone: 'accent' },
	done: { label: '完成', tone: 'success' },
	error: { label: '失败', tone: 'danger' },
	denied: { label: '已拒绝', tone: 'neutral' },
};

export interface ToolResultCardProps {
	execution: ToolExecutionItem;
	approval?: PendingApprovalItem;
	onApprove?: (id: string) => void;
	onDeny?: (id: string) => void;
	className?: string;
}

export function ToolResultCard({
	execution,
	approval,
	onApprove,
	onDeny,
	className,
}: ToolResultCardProps) {
	const statusInfo = STATUS_META[execution.status];
	const customRenderer = execution.resultView
		? getToolResultRenderer(execution.resultView.type)
		: undefined;

	return (
		<article className={clsx(styles.card, className)} aria-label={`工具调用 ${execution.toolName}`}>
			<header className={styles.header}>
				<div className={styles.identity}>
					<span className={styles.toolName}>{execution.toolName}</span>
					<Badge tone="neutral" size="sm">
						{execution.category}
					</Badge>
				</div>
				<Badge tone={statusInfo.tone} size="sm" dot>
					{statusInfo.label}
				</Badge>
			</header>

			{approval ? (
				<div className={styles.approvalBox} role="region" aria-label="工具审批">
					<p className={styles.approvalText}>{approval.summary}</p>
					{approval.commandOrTarget ? (
						<pre className={styles.pre}>{approval.commandOrTarget}</pre>
					) : null}
					<div className={styles.approvalActions}>
						<Button size="sm" variant="secondary" onClick={() => onDeny?.(approval.id)}>
							拒绝
						</Button>
						<Button size="sm" variant="primary" onClick={() => onApprove?.(approval.id)}>
							允许
						</Button>
					</div>
				</div>
			) : null}

			{execution.argsPreview ? (
				<details className={styles.details}>
					<summary>调用参数</summary>
					<pre className={styles.pre}>{execution.argsPreview}</pre>
				</details>
			) : null}

			{execution.resultView ? (
				customRenderer ? (
					customRenderer(execution.resultView, execution)
				) : (
					renderDefaultResult(execution.resultView, execution)
				)
			) : execution.liveOutput ? (
				<pre className={styles.pre}>{execution.liveOutput}</pre>
			) : null}
		</article>
	);
}
