import { TASK_BACKEND_LABEL } from '../../../shared/agent-routing.js';
import { useId, useState, type ReactNode } from 'react';

import { Button } from '../../components/Button';
import type { TaskCardState, TaskCardStatus } from '../../../shared/webview';
import styles from '../style.module.css';

type TaskCardProps = {
	task: TaskCardState;
	onCancel: (taskId: string) => void;
	onRespondApproval: (taskId: string, approvalId: string, approved: boolean) => void;
	onReconcile: (taskId: string) => void;
	onExplain: (taskId: string) => void;
	explainDisabled: boolean;
	onReview: (taskId: string) => void;
	onOpenDiff: (taskId: string) => void;
};

const STATUS: Record<TaskCardStatus, { label: string; tone: string }> = {
	queued: { label: '排队中', tone: 'neutral' },
	registered: { label: '已登记', tone: 'active' },
	starting: { label: '启动中', tone: 'active' },
	running: { label: '执行中', tone: 'active' },
	awaiting_approval: { label: '待审批', tone: 'warning' },
	cancelling: { label: '取消中', tone: 'neutral' },
	completed: { label: '执行完成', tone: 'success' },
	failed: { label: '执行失败', tone: 'error' },
	cancelled: { label: '已取消', tone: 'neutral' },
	pending_reconcile: { label: '待核对', tone: 'warning' },
};

const ATTRIBUTION_LABEL = {
	task: '本次任务',
	mixed_with_preexisting: '原先已有编辑',
	mixed_with_external: '可能有外部编辑',
	unverified: '归属待核对',
};

const DELIVERY_LABEL = {
	accepted: '已接受',
	queued_next_turn: '待发送',
	unconfirmed: '投递未确认',
	rejected: '未接受',
};

const COMMAND_LABEL = {
	passed: '退出 0',
	failed: '执行失败',
	running: '运行中',
	interrupted: '已中断',
};

const APPROVAL_LABEL = {
	command: '运行命令',
	file_change: '修改文件',
	permissions: '授予权限',
	other: '执行操作',
};

function DetailSection({ label, children }: { label: string; children: ReactNode }) {
	return (
		<section className={styles.taskDetailSection}>
			<h3>{label}</h3>
			{children}
		</section>
	);
}

export function TaskCard({
	task,
	onCancel,
	onRespondApproval,
	onReconcile,
	onExplain,
	explainDisabled,
	onReview,
	onOpenDiff,
}: TaskCardProps) {
	const titleId = useId();
	const detailsId = useId();
	const [tab, setTab] = useState<'brief' | 'evidence' | 'activity' | null>(null);
	const status = STATUS[task.status];
	const isTerminal = ['completed', 'failed', 'cancelled'].includes(task.status);
	const canCancel = ['registered', 'starting', 'running', 'awaiting_approval'].includes(
		task.status,
	);
	const lastEvent = task.recentEvents.at(-1);

	return (
		<article className={styles.taskCard} data-tone={status.tone} aria-labelledby={titleId}>
			<header className={styles.taskCardHeader}>
				<span className={styles.taskCardType}>
					{task.reviewOf ? '独立验收' : (TASK_BACKEND_LABEL[task.backend] ?? 'Codex')}
					{task.model ? ` · ${task.model}` : ''}
				</span>
				<span className={styles.taskCardBadge} role="status">
					{status.label}
				</span>
			</header>

			<h2 id={titleId} className={styles.taskCardGoal}>
				{task.goal}
			</h2>
			{task.lastError && <p className={styles.taskCardError}>{task.lastError}</p>}
			{!isTerminal && lastEvent && !task.pendingApprovals.length && (
				<p className={styles.taskCardActivity}>{lastEvent.summary}</p>
			)}

			{task.pendingApprovals.map((approval) => {
				const target = approval.command ?? approval.target;
				return (
					<section
						key={approval.id}
						className={styles.taskApprovalItem}
						aria-label={APPROVAL_LABEL[approval.kind]}
					>
						<strong>{APPROVAL_LABEL[approval.kind]}</strong>
						<p>{approval.summary}</p>
						{target && <code className={styles.taskApprovalTarget}>{target}</code>}
						{approval.cwd && <span className={styles.taskDetailText}>{approval.cwd}</span>}
						<div className={styles.taskApprovalActions}>
							<Button
								className={styles.primaryButton}
								onClick={() => onRespondApproval(task.taskId, approval.id, true)}
							>
								批准
							</Button>
							<Button
								className={styles.secondaryButton}
								onClick={() => onRespondApproval(task.taskId, approval.id, false)}
							>
								拒绝
							</Button>
						</div>
					</section>
				);
			})}

			{isTerminal && (
				<div className={styles.taskEvidenceSummary}>
					<span>{task.changedFiles.length} 个变更文件</span>
					<span>{task.verifications.length} 条命令记录</span>
				</div>
			)}

			<div className={styles.taskCardActions}>
				{canCancel && (
					<Button className={styles.secondaryButton} onClick={() => onCancel(task.taskId)}>
						取消任务
					</Button>
				)}
				{task.status === 'pending_reconcile' && (
					<Button className={styles.primaryButton} onClick={() => onReconcile(task.taskId)}>
						核对状态
					</Button>
				)}
				{isTerminal && (
					<Button
						className={styles.primaryButton}
						disabled={explainDisabled}
						title={explainDisabled ? '等待当前回复结束' : undefined}
						onClick={() => onExplain(task.taskId)}
					>
						{task.reviewOf ? '解释验收结果' : '解释改动'}
					</Button>
				)}
				{task.hasDiff && (
					<Button className={styles.secondaryButton} onClick={() => onOpenDiff(task.taskId)}>
						查看 diff
					</Button>
				)}
				{task.status === 'completed' && !task.reviewOf && (
					<Button className={styles.secondaryButton} onClick={() => onReview(task.taskId)}>
						独立验收
					</Button>
				)}
			</div>

			<nav className={styles.taskCardTabs} aria-label="任务详情">
				{(
					[
						{ id: 'brief', label: '派工单' },
						{ id: 'evidence', label: '证据' },
						{ id: 'activity', label: '活动' },
					] as const
				).map(({ id, label }) => (
					<Button
						key={id}
						className={styles.navButton}
						aria-expanded={tab === id}
						aria-controls={detailsId}
						onClick={() => setTab(tab === id ? null : id)}
					>
						{label}
					</Button>
				))}
			</nav>

			<div id={detailsId} hidden={!tab} className={styles.taskCardDetails}>
				{tab === 'brief' && (
					<>
						{[
							{ label: '修改范围', items: task.scope },
							{ label: '约束', items: task.constraints },
							{ label: '验收条件', items: task.acceptance },
						]
							.filter(({ items }) => items.length > 0)
							.map(({ label, items }) => (
								<DetailSection key={label} label={label}>
									<ul className={styles.taskDetailList}>
										{items.map((text, index) => (
											<li key={index}>{text}</li>
										))}
									</ul>
								</DetailSection>
							))}
						<DetailSection label="执行上下文">
							{task.contextRefs.length > 0 ? (
								<ul className={styles.taskDetailList}>
									{task.contextRefs.map((item, index) => (
										<li key={index}>
											{item.label}
											{item.hasSnapshot ? ' · 含快照' : ''}
											{item.path && <code className={styles.taskPath}>{item.path}</code>}
											{item.source && <small>{item.source}</small>}
										</li>
									))}
								</ul>
							) : (
								<p className={styles.taskDetailText}>未附加上下文。</p>
							)}
						</DetailSection>
						<code className={styles.taskDetailText} title="任务 ID">
							{task.taskId}
						</code>
					</>
				)}
				{tab === 'evidence' && (
					<>
						<DetailSection label="变更文件">
							{task.changedFiles.length ? (
								<ul className={styles.evidenceList}>
									{task.changedFiles.map((file) => (
										<li key={file.path}>
											<code>{file.path}</code>
											<small>{ATTRIBUTION_LABEL[file.attribution]}</small>
										</li>
									))}
								</ul>
							) : (
								<p className={styles.taskDetailText}>暂无变更记录。</p>
							)}
						</DetailSection>
						<DetailSection label="命令记录">
							{task.verifications.length ? (
								<ul className={styles.evidenceList}>
									{task.verifications.map((command) => (
										<li key={command.id} data-command-status={command.status}>
											<code>{command.command}</code>
											<small>
												{COMMAND_LABEL[command.status]}
												{command.exitCode ? ` · 退出 ${command.exitCode}` : ''}
											</small>
										</li>
									))}
								</ul>
							) : (
								<p className={styles.taskDetailText}>暂无命令记录。</p>
							)}
						</DetailSection>
						{task.unverifiedNotes.length > 0 && (
							<DetailSection label="待核实">
								<ul className={styles.taskDetailList}>
									{task.unverifiedNotes.map((note, index) => (
										<li key={index}>{note}</li>
									))}
								</ul>
							</DetailSection>
						)}
					</>
				)}
				{tab === 'activity' && (
					<>
						<DetailSection label="最近活动">
							{task.recentEvents.length ? (
								<ol className={styles.taskDetailList}>
									{task.recentEvents
										.slice()
										.reverse()
										.map((event) => (
											<li key={event.seq}>{event.summary}</li>
										))}
								</ol>
							) : (
								<p className={styles.taskDetailText}>暂无活动。</p>
							)}
						</DetailSection>
						{task.instructions.length > 0 && (
							<DetailSection label="补充要求">
								<ul className={styles.taskDetailList}>
									{task.instructions.map((item) => (
										<li key={item.id}>
											{item.text}
											<small>
												{DELIVERY_LABEL[item.deliveryStatus]}
												{item.reason ? ` · ${item.reason}` : ''}
											</small>
										</li>
									))}
								</ul>
							</DetailSection>
						)}
					</>
				)}
			</div>
		</article>
	);
}
