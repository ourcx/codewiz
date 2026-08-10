import type React from 'react';

import { Button } from '../../components/Button';
import ReadonlyTerminal from '../../components/ReadonlyTerminal';
import type { WebviewState } from '../../types';
import styles from '../style.module.css';

type ToolPanelProps = {
	// 单次工具调用的执行记录。它和聊天消息共用时间线，所以这里一次只渲染一张卡片。
	execution: WebviewState['tools']['executions'][number];
	// approval 只表示这张卡片当前是否需要展示允许/拒绝按钮。
	approval?: WebviewState['tools']['pendingApprovals'][number];
	// 用户点击允许/拒绝后只把 requestId 回传，具体执行权仍留在扩展侧。
	onApprove: (requestId: string) => void;
	onDeny: (requestId: string) => void;
};

function renderToolResult(execution: ToolPanelProps['execution']) {
	if (execution.category === 'terminal') {
		return <ReadonlyTerminal execution={execution} />;
	}

	return (
		<>
			{execution.liveOutput ? (
				<CollapsedToolBlock title="工具输出">
					<pre className={styles.toolLiveOutput}>{execution.liveOutput}</pre>
				</CollapsedToolBlock>
			) : null}
			{execution.resultView?.type === 'text' ? (
				<CollapsedToolBlock title="工具结果">
					<pre className={styles.toolResultText}>{execution.resultView.text}</pre>
				</CollapsedToolBlock>
			) : null}
			{execution.resultView?.type === 'json' ? (
				<CollapsedToolBlock title="工具结果">
					<pre className={styles.toolResultText}>{execution.resultView.json}</pre>
				</CollapsedToolBlock>
			) : null}
		</>
	);
}
/**
 * 折叠工具结果块
 * @param title 块标题
 * @param children 块内容
 * @returns 折叠工具结果块组件
 */
function CollapsedToolBlock({ title, children }: { title: string; children: React.ReactNode }) {
	return (
		<details className={styles.toolCollapse}>
			<summary className={styles.toolCollapseSummary}>
				<span className={styles.toolCollapseIcon} aria-hidden="true">
					加载中....
				</span>
				<span>{title}</span>
			</summary>
			<div className={styles.toolCollapseContent}>{children}</div>
		</details>
	);
}

// 单个工具调用作为对话流里的消息项渲染。
// 点击允许后只会移除 approval 按钮状态，execution 卡片本身继续留在时间线里。
export function ToolPanel({ execution, approval, onApprove, onDeny }: ToolPanelProps) {
	return (
		<article className={styles.toolExecutionCard} aria-label={`工具调用 ${execution.toolName}`}>
			<div className={styles.toolExecutionMeta}>
				<span className={styles.toolExecutionIcon} aria-hidden="true">
					◈
				</span>
				<span className={styles.toolName}>{execution.toolName}</span>
				<span className={styles.toolChip}>{execution.status}</span>
			</div>
			{approval ? <p className={styles.toolApprovalSummary}>{approval.summary}</p> : null}
			{execution.category !== 'terminal' ? (
				<CollapsedToolBlock title="工具输入">
					<pre className={styles.toolArgsPreview}>{execution.argsPreview}</pre>
				</CollapsedToolBlock>
			) : null}
			{approval ? (
				<div className={styles.toolApprovalActions}>
					<Button
						className={styles.secondaryButton}
						onClick={() => {
							// 拒绝后卡片保留，状态会变成 denied，并回填给 LLM 继续推理。
							onDeny(execution.id);
						}}
					>
						拒绝
					</Button>
					<Button
						className={styles.primaryButton}
						onClick={() => {
							// 允许后卡片保留，状态会从 pending_approval 变成 running/done。
							onApprove(execution.id);
						}}
					>
						允许
					</Button>
				</div>
			) : null}
			{renderToolResult(execution)}
		</article>
	);
}
