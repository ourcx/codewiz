import { useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { TASK_BACKEND_LABEL } from '../../shared/agent-routing.js';
import type {
	ChatMessageState,
	EditorContextEntry,
	TaskCardState,
	ToolExecutionState,
} from '../../shared/webview.js';
import type {
	SavedCapability,
	WorkbenchAction,
	WorkbenchHostMessage,
	WorkbenchSnapshot,
	WorkbenchTab,
} from '../../shared/workbench.js';
import { Button } from '../components/Button';
import { TextInput } from '../components/TextInput';
import { listWorkbenchSessions, presentWorkbenchSession } from './session-state';
import { AgentInventory, type CapabilitySource, type InventoryState } from './agent-inventory';
import styles from './style.module.css';

const api = window.acquireVsCodeApi?.<WorkbenchAction>();
const post = (action: WorkbenchAction) => api?.postMessage(action);

const tabs = [
	{ id: 'sessions', label: '会话' },
	{ id: 'activity', label: '执行动态' },
	{ id: 'artifacts', label: '任务产物' },
	{ id: 'context', label: '上下文' },
	{ id: 'capabilities', label: '能力' },
] as const;

const taskStatus: Record<TaskCardState['status'], string> = {
	registered: '已登记',
	starting: '启动中',
	running: '执行中',
	awaiting_approval: '待审批',
	cancelling: '取消中',
	completed: '已完成',
	failed: '失败',
	cancelled: '已取消',
	pending_reconcile: '待核对',
};
const toolStatus: Record<ToolExecutionState['status'], string> = {
	pending_approval: '待审批',
	running: '执行中',
	done: '已完成',
	error: '失败',
	denied: '已拒绝',
};
const fileStatus: Record<string, string> = {
	added: '新增',
	modified: '修改',
	deleted: '删除',
	renamed: '重命名',
	untracked: '新增未跟踪',
};
const attribution: Record<TaskCardState['changedFiles'][number]['attribution'], string> = {
	task: '本次任务',
	mixed_with_preexisting: '包含原有改动',
	mixed_with_external: '可能包含外部改动',
	unverified: '归属待核对',
};
const verificationStatus = {
	running: '运行中',
	passed: '通过',
	failed: '失败',
	interrupted: '已中断',
};
const formatTime = (value: number) =>
	new Date(value).toLocaleTimeString('zh-CN', {
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
	});
const basename = (filePath: string) => filePath.split(/[\\/]/).at(-1) || filePath;

function Actions({ children }: { children: ReactNode }) {
	return <div className={styles.actions}>{children}</div>;
}

function Empty({ children }: { children: ReactNode }) {
	return <p className={styles.empty}>{children}</p>;
}

function Output({ label, content }: { label: string; content: string }) {
	return (
		<section className={styles.outputSection} aria-label={label}>
			<h3>{label}</h3>
			<pre tabIndex={0}>{content}</pre>
		</section>
	);
}

function ToolDetail({
	tool,
	approval,
}: {
	tool: ToolExecutionState;
	approval?: WorkbenchSnapshot['tools']['pendingApprovals'][number];
}) {
	const result = tool.resultView;
	const finalOutput =
		result?.type === 'text' ? result.text : result?.type === 'json' ? result.json : undefined;
	const output = finalOutput || tool.liveOutput;
	return (
		<>
			<div className={styles.detailHeading}>
				<h2>{tool.toolName}</h2>
				<span className={styles.status} data-status={tool.status}>
					{toolStatus[tool.status]}
				</span>
			</div>
			{approval && (
				<div className={styles.notice}>
					<p>{approval.summary}</p>
					<Actions>
						<button onClick={() => post({ type: 'tool-approval', id: tool.id, approved: true })}>
							允许
						</button>
						<button onClick={() => post({ type: 'tool-approval', id: tool.id, approved: false })}>
							拒绝
						</button>
					</Actions>
				</div>
			)}
			{result?.type === 'terminal' && (
				<p className={styles.meta}>
					退出码 {result.exitCode}
					{result.timedOut ? ' · 已超时' : ''}
					{result.truncated ? ' · 输出已截断' : ''} · {result.cwd}
				</p>
			)}
			{output && (
				<Output label={tool.status === 'running' ? '实时输出' : '工具结果'} content={output} />
			)}
			{tool.argsPreview && (
				<details>
					<summary>工具参数</summary>
					<pre tabIndex={0}>{tool.argsPreview}</pre>
				</details>
			)}
			{!output && tool.status === 'running' && <Empty>正在执行，等待工具输出。</Empty>}
		</>
	);
}

function TaskApprovals({ task }: { task: TaskCardState }) {
	return (
		<>
			{task.pendingApprovals.map((approval) => (
				<div className={styles.notice} key={approval.id}>
					<p>{approval.summary}</p>
					{(approval.command || approval.target) && (
						<pre>{approval.command || approval.target}</pre>
					)}
					<Actions>
						<Button
							onClick={() =>
								post({
									type: 'task-approval',
									taskId: task.taskId,
									approvalId: approval.id,
									approved: true,
								})
							}
						>
							允许
						</Button>
						<Button
							onClick={() =>
								post({
									type: 'task-approval',
									taskId: task.taskId,
									approvalId: approval.id,
									approved: false,
								})
							}
						>
							拒绝
						</Button>
					</Actions>
				</div>
			))}
		</>
	);
}

function TaskProgress({ task }: { task: TaskCardState }) {
	return (
		<>
			<div className={styles.detailHeading}>
				<h2>{task.goal}</h2>
				<span className={styles.status} data-status={task.status}>
					{taskStatus[task.status]}
				</span>
			</div>
			<p className={styles.meta}>
				{TASK_BACKEND_LABEL[task.backend]}
				{task.model ? ` · ${task.model}` : ''}
			</p>
			{task.lastError && (
				<p role="alert" className={styles.error}>
					{task.lastError}
				</p>
			)}
			<TaskApprovals task={task} />
			{task.recentEvents.length ? (
				<ol className={styles.events} aria-label="任务事件">
					{task.recentEvents
						.slice()
						.reverse()
						.map((event) => (
							<li key={event.seq}>
								<time>{formatTime(event.timestamp)}</time>
								<span>{event.summary}</span>
							</li>
						))}
				</ol>
			) : (
				<Empty>暂无任务事件。</Empty>
			)}
		</>
	);
}

function RecordList({ label, children }: { label: string; children: ReactNode }) {
	return (
		<nav className={styles.recordList} aria-label={label}>
			{children}
		</nav>
	);
}

function RecordButton({
	title,
	meta,
	status,
	selected,
	onClick,
}: {
	title: string;
	meta: string;
	status?: string;
	selected: boolean;
	onClick: () => void;
}) {
	return (
		<button type="button" aria-pressed={selected} onClick={onClick} className={styles.record}>
			<span className={styles.recordTitle}>{title}</span>
			<span className={styles.recordMeta}>
				{meta}
				{status && (
					<>
						{' '}
						· <span>{status}</span>
					</>
				)}
			</span>
		</button>
	);
}

function Activity({ tools, tasks }: Pick<WorkbenchSnapshot, 'tools' | 'tasks'>) {
	const [selection, setSelection] = useState<string>();
	const records = [
		...tools.executions.map((tool) => ({ id: `tool:${tool.id}`, time: tool.createdAt, tool })),
		...tasks.map((task) => ({ id: `task:${task.taskId}`, time: task.updatedAt, task })),
	].sort((a, b) => b.time - a.time);
	const current = records.find(({ id }) => id === selection) ?? records[0];
	if (!current) return <Empty>暂无执行记录。侧栏发起的工具调用和后台任务会显示在这里。</Empty>;
	return (
		<div className={styles.split}>
			<RecordList label="执行记录">
				{records.map((record) =>
					'tool' in record ? (
						<RecordButton
							key={record.id}
							selected={record.id === current.id}
							title={record.tool.toolName}
							meta={`工具 · ${formatTime(record.time)}`}
							status={toolStatus[record.tool.status]}
							onClick={() => setSelection(record.id)}
						/>
					) : (
						<RecordButton
							key={record.id}
							selected={record.id === current.id}
							title={record.task.goal}
							meta={`${TASK_BACKEND_LABEL[record.task.backend]} · ${formatTime(record.time)}`}
							status={taskStatus[record.task.status]}
							onClick={() => setSelection(record.id)}
						/>
					),
				)}
			</RecordList>
			<div className={styles.detail} key={current.id}>
				{'tool' in current ? (
					<ToolDetail
						tool={current.tool}
						approval={tools.pendingApprovals.find(({ id }) => id === current.tool.id)}
					/>
				) : (
					<TaskProgress task={current.task} />
				)}
			</div>
		</div>
	);
}

function CapabilityForm({
	initialTitle,
	initialText,
	id,
	replyId,
	onCancel,
}: {
	initialTitle: string;
	initialText: string;
	id?: string;
	replyId?: string;
	onCancel: () => void;
}) {
	const [title, setTitle] = useState(initialTitle);
	const [text, setText] = useState(initialText);
	return (
		<form
			className={styles.capabilityForm}
			onSubmit={(event) => {
				event.preventDefault();
				post({ type: 'save-capability', id, replyId, title, text });
			}}
		>
			<label>
				能力名称
				<TextInput
					value={title}
					onChange={setTitle}
					maxLength={80}
					required
					placeholder="例如：方案交叉评审"
				/>
			</label>
			<label>
				方法和适用条件
				<textarea
					value={text}
					onChange={(event) => setText(event.target.value)}
					rows={6}
					maxLength={16_000}
					required
				/>
			</label>
			<Actions>
				<Button type="submit" disabled={!title.trim() || !text.trim() || text.length > 16_000}>
					保存能力
				</Button>
				<Button onClick={onCancel}>取消</Button>
			</Actions>
		</form>
	);
}

function Capabilities({ entries }: { entries: SavedCapability[] }) {
	const [selectedId, setSelected] = useState<string>();
	const [edit, setEdit] = useState(false);
	const entry = entries.find((candidate) => candidate.id === selectedId) ?? entries[0];
	if (!entry && !edit)
		return (
			<div className={styles.sessionEmpty}>
				<h2>能力库</h2>
				<Empty>可以从会话回复中保存一套方法，也可以自己写。</Empty>
				<Button
					onClick={() => {
						setSelected(undefined);
						setEdit(true);
					}}
				>
					新建能力
				</Button>
			</div>
		);
	return (
		<div className={`${styles.split} ${styles.sessionSplit}`}>
			<RecordList label="已保存能力">
				<Button
					onClick={() => {
						setSelected(undefined);
						setEdit(true);
					}}
				>
					新建能力
				</Button>
				{entries.map((candidate) => (
					<RecordButton
						key={candidate.id}
						title={candidate.title}
						meta={candidate.source?.participant ?? '手动保存'}
						selected={!edit && candidate === entry}
						onClick={() => {
							setSelected(candidate.id);
							setEdit(false);
						}}
					/>
				))}
			</RecordList>
			<div className={`${styles.detail} ${styles.sessionDetail}`}>
				{edit ? (
					<CapabilityForm
						key={selectedId ?? 'new'}
						id={selectedId}
						initialTitle={selectedId && entry ? entry.title : ''}
						initialText={selectedId && entry ? entry.text : ''}
						onCancel={() => setEdit(false)}
					/>
				) : (
					entry && (
						<>
							<div className={styles.detailHeading}>
								<h2>{entry.title}</h2>
								<Actions>
									<Button onClick={() => post({ type: 'apply-capability', id: entry.id })}>
										加入对话草稿
									</Button>
									<Button
										onClick={() => {
											setSelected(entry.id);
											setEdit(true);
										}}
									>
										编辑
									</Button>
								</Actions>
							</div>
							{entry.source && (
								<p className={styles.meta}>
									{[entry.source.participant, entry.source.model].filter(Boolean).join(' · ') ||
										'来自会话回复'}
								</p>
							)}
							<article className={styles.sessionReply}>
								<p>{entry.text}</p>
							</article>
						</>
					)
				)}
			</div>
		</div>
	);
}

function SessionReply({ message }: { message: ChatMessageState }) {
	const [saving, setSaving] = useState(false);
	return (
		<article className={styles.sessionReply} data-response-status={message.status}>
			<div className={styles.detailHeading}>
				<strong>{message.participant ?? 'CodeWiz'}</strong>
				<span className={styles.meta}>
					{[
						message.model,
						message.discussionLabel,
						message.status === 'error' ? '失败' : message.status === 'stopped' ? '已停止' : '',
					]
						.filter(Boolean)
						.join(' · ')}
				</span>
			</div>
			<p>{message.content || '正在生成…'}</p>
			{message.status === 'done' &&
				message.content.trim() &&
				(saving ? (
					<CapabilityForm
						initialTitle=""
						initialText={message.content.slice(0, 16_000)}
						replyId={message.id}
						onCancel={() => setSaving(false)}
					/>
				) : (
					<Actions>
						<Button onClick={() => setSaving(true)}>存为能力</Button>
					</Actions>
				))}
		</article>
	);
}

function Sessions({
	snapshot,
	selectedId,
	selectSession,
	openArtifact,
}: {
	snapshot: WorkbenchSnapshot;
	selectedId?: string;
	selectSession: (id?: string) => void;
	openArtifact: (taskId: string) => void;
}) {
	const sessions = listWorkbenchSessions(snapshot);
	const activeId = snapshot.conversation?.activeMessageId;
	const current =
		sessions.find(({ request }) => request.id === selectedId) ??
		sessions.find(({ request }) => request.id === activeId) ??
		sessions[0];
	if (!current)
		return (
			<div className={styles.sessionEmpty}>
				<h2>当前会话</h2>
				<Empty>在 CodeWiz 侧栏发起对话，这里会显示回复、执行过程和相关任务。</Empty>
			</div>
		);
	const { status, final, process, collapseProcess } = presentWorkbenchSession(current, activeId);
	const processItems = [
		...process.map((message) => ({ time: message.createdAt, message })),
		...current.tools.map((tool) => ({ time: tool.createdAt, tool })),
	].sort((left, right) => left.time - right.time);
	const processContents = processItems.map((item) =>
		'message' in item ? (
			<SessionReply key={`reply:${item.message.id}`} message={item.message} />
		) : (
			<div className={styles.sessionTool} key={`tool:${item.tool.id}`}>
				<ToolDetail
					tool={item.tool}
					approval={snapshot.tools.pendingApprovals.find(({ id }) => id === item.tool.id)}
				/>
			</div>
		),
	);
	return (
		<div className={`${styles.split} ${styles.sessionSplit}`}>
			<RecordList label="对话轮次">
				{selectedId && <Button onClick={() => selectSession(undefined)}>跟随最新</Button>}
				{sessions.map((session) => (
					<RecordButton
						key={session.request.id}
						title={session.request.content}
						meta={formatTime(session.request.createdAt)}
						status={presentWorkbenchSession(session, activeId).status}
						selected={session === current}
						onClick={() => selectSession(session.request.id)}
					/>
				))}
			</RecordList>
			<section
				key={current.request.id}
				className={`${styles.detail} ${styles.sessionDetail}`}
				aria-label="会话详情"
			>
				<header className={styles.sessionRequest}>
					<span className={styles.status}>{status}</span>
					<h2>{current.request.content}</h2>
				</header>
				{final.map((message) => (
					<SessionReply key={message.id} message={message} />
				))}
				{(process.length > 0 || current.tools.length > 0) &&
					(collapseProcess ? (
						<details className={styles.sessionProcess}>
							<summary>
								执行过程{' '}
								<span className={styles.meta}>
									{[
										process.length ? `${process.length} 条记录` : '',
										current.tools.length ? `${current.tools.length} 次工具调用` : '',
									]
										.filter(Boolean)
										.join(' · ')}
								</span>
							</summary>
							<div>{processContents}</div>
						</details>
					) : (
						processContents
					))}
				{current.tasks.length > 0 && (
					<section className={styles.section} aria-label="关联任务">
						<h3>关联任务</h3>
						{current.tasks.map((task) => (
							<div className={styles.row} key={task.taskId}>
								<div>
									<strong>{task.goal}</strong>
									<span className={styles.meta}>
										{TASK_BACKEND_LABEL[task.backend]} · {taskStatus[task.status]}
									</span>
								</div>
								<Button onClick={() => openArtifact(task.taskId)}>查看产物</Button>
								{(task.lastError || task.pendingApprovals.length > 0) && (
									<section className={styles.sessionTaskAttention} aria-label="任务状态">
										{task.lastError && (
											<p className={styles.error} role="alert">
												{task.lastError}
											</p>
										)}
										<TaskApprovals task={task} />
									</section>
								)}
							</div>
						))}
					</section>
				)}
			</section>
		</div>
	);
}

function Artifacts({ tasks, initialId }: { tasks: TaskCardState[]; initialId?: string }) {
	const [selectedId, setSelectedId] = useState(initialId);
	const ordered = tasks.slice().sort((a, b) => b.updatedAt - a.updatedAt);
	const task = ordered.find(({ taskId }) => taskId === selectedId) ?? ordered[0];
	if (!task) return <Empty>暂无任务产物。变更文件、差异和验证记录会按任务归档。</Empty>;
	return (
		<div className={styles.split}>
			<RecordList label="任务归档">
				{ordered.map((entry) => (
					<RecordButton
						key={entry.taskId}
						selected={entry.taskId === task.taskId}
						title={entry.goal}
						meta={`${TASK_BACKEND_LABEL[entry.backend]} · ${entry.changedFiles.length} 个文件`}
						status={taskStatus[entry.status]}
						onClick={() => setSelectedId(entry.taskId)}
					/>
				))}
			</RecordList>
			<div className={styles.detail} key={task.taskId}>
				<div className={styles.detailHeading}>
					<h2>{task.goal}</h2>
					{task.hasDiff && (
						<button onClick={() => post({ type: 'open-diff', taskId: task.taskId })}>
							查看任务差异
						</button>
					)}
				</div>
				<section className={styles.section} aria-labelledby="artifact-files">
					<h3 id="artifact-files">变更文件</h3>
					{!task.changedFiles.length && <p className={styles.meta}>暂无变更文件。</p>}
					{task.changedFiles.map((file) => (
						<div className={styles.row} key={file.path}>
							<div>
								<strong>{file.path}</strong>
								<span className={styles.meta}>
									{fileStatus[file.status] || file.status} · {attribution[file.attribution]}
								</span>
							</div>
							<Actions>
								{file.status !== 'deleted' && (
									<button
										onClick={() =>
											post({ type: 'open-file', taskId: task.taskId, filePath: file.path })
										}
									>
										打开
									</button>
								)}
								{task.hasDiff && (
									<button
										onClick={() =>
											post({ type: 'open-diff', taskId: task.taskId, filePath: file.path })
										}
									>
										差异
									</button>
								)}
							</Actions>
						</div>
					))}
				</section>
				<section className={styles.section} aria-labelledby="artifact-checks">
					<h3 id="artifact-checks">验证记录</h3>
					{!task.verifications.length && <p className={styles.meta}>暂无验证记录。</p>}
					{task.verifications.map((entry) => (
						<div className={styles.row} key={entry.id}>
							<div>
								<strong>{entry.command}</strong>
								<span className={styles.meta}>
									{verificationStatus[entry.status]}
									{entry.exitCode !== null ? ` · 退出码 ${entry.exitCode}` : ''}
								</span>
							</div>
							<button
								onClick={() =>
									post({ type: 'open-verification', taskId: task.taskId, verificationId: entry.id })
								}
							>
								查看输出
							</button>
						</div>
					))}
				</section>
				{!!task.unverifiedNotes.length && (
					<section className={styles.section}>
						<h3>待核实</h3>
						<ul>
							{task.unverifiedNotes.map((note, index) => (
								<li key={index}>{note}</li>
							))}
						</ul>
					</section>
				)}
			</div>
		</div>
	);
}

function Context({
	entries,
	tasks,
	discussion,
}: {
	entries: EditorContextEntry[];
	tasks: TaskCardState[];
	discussion?: WorkbenchSnapshot['discussion'];
}) {
	const [taskId, setTaskId] = useState('');
	const withContext = tasks.filter((task) => task.contextRefs.length);
	const task = withContext.find((entry) => entry.taskId === taskId);
	return (
		<div className={styles.context}>
			{discussion && (
				<section className={styles.section} aria-labelledby="discussion-context">
					<h2 id="discussion-context">协作上下文</h2>
					<p>{discussion.prompt}</p>
					<p className={styles.meta}>
						{discussion.phase === 'synthesis'
							? '整理讨论结论'
							: discussion.phase === 'independent'
								? '独立作答'
								: `第 ${discussion.round} 轮交叉讨论`}
					</p>
					{discussion.attachments.map(({ path, lineStart, lineEnd }, index) => (
						<p className={styles.meta} key={index}>
							{path}
							{lineStart ? ` · 第 ${lineStart}–${lineEnd} 行` : ''}
						</p>
					))}
					{discussion.notes.map(({ id, text }) => (
						<details key={id}>
							<summary>{id}</summary>
							<pre tabIndex={0}>{text}</pre>
						</details>
					))}
					{!discussion.notes.length && (
						<p className={styles.meta}>本轮使用同一份原始资料独立作答。</p>
					)}
				</section>
			)}
			<section className={styles.section} aria-labelledby="chat-context">
				<div className={styles.detailHeading}>
					<h2 id="chat-context">
						对话附件 <span className={styles.meta}>{entries.length} 项</span>
					</h2>
					<Actions>
						<button onClick={() => post({ type: 'add-context-files' })}>添加文件…</button>
						{entries.length > 1 && (
							<button onClick={() => post({ type: 'clear-context' })}>清空</button>
						)}
					</Actions>
				</div>
				{!entries.length && (
					<p className={styles.meta}>
						可在这里添加文件，也可以在源码编辑器中右键，把文件或选区加入 CodeWiz。
					</p>
				)}
				{entries.map((entry) => (
					<div className={styles.row} key={entry.id}>
						<details>
							<summary>
								<strong>{basename(entry.fileName)}</strong>{' '}
								<span className={styles.meta}>
									{entry.lineStart ? `第 ${entry.lineStart}–${entry.lineEnd} 行` : '文件'}
									{entry.dirty ? ' · 未保存快照' : ''}
									{entry.truncated ? ' · 已截断' : ''}
								</span>
							</summary>
							<p className={styles.meta}>{entry.fileName}</p>
							<pre tabIndex={0}>{entry.content}</pre>
						</details>
						<button
							aria-label={`移除 ${basename(entry.fileName)}`}
							onClick={() => post({ type: 'remove-context', id: entry.id })}
						>
							移除
						</button>
					</div>
				))}
			</section>
			<section className={styles.section} aria-labelledby="task-context">
				<h2 id="task-context">任务派工上下文</h2>
				{!withContext.length ? (
					<p className={styles.meta}>暂无任务携带的上下文。</p>
				) : (
					<>
						<select
							aria-label="查看任务上下文"
							value={taskId}
							onChange={(event) => setTaskId(event.target.value)}
						>
							<option value="">选择任务</option>
							{withContext.map((entry) => (
								<option key={entry.taskId} value={entry.taskId}>
									{entry.goal}
								</option>
							))}
						</select>
						{task?.contextRefs.map((ref, index) => (
							<div className={styles.row} key={index}>
								<div>
									<strong>{ref.label}</strong>
									<span className={styles.meta}>{ref.path || ref.source || '任务资料'}</span>
								</div>
								<span className={styles.meta}>{ref.hasSnapshot ? '附有快照' : '引用'}</span>
							</div>
						))}
					</>
				)}
			</section>
		</div>
	);
}

function App() {
	const [tab, setTab] = useState<WorkbenchTab>('sessions');
	const [snapshot, setSnapshot] = useState<WorkbenchSnapshot>();
	const [selectedSession, setSelectedSession] = useState<string>();
	const [selectedArtifact, setSelectedArtifact] = useState<string>();
	const [capabilityRevision, setCapabilityRevision] = useState(0);
	const [capabilitySource, setCapabilitySource] = useState<CapabilitySource>('codex');
	const [inventory, setInventory] = useState<InventoryState>();
	const selectTab = (next: WorkbenchTab) => setTab(next);
	useEffect(() => {
		post({ type: 'view-tab', tab });
	}, [tab]);
	const [error, setError] = useState<string>();

	useEffect(() => {
		const receive = ({ data }: MessageEvent<WorkbenchHostMessage>) => {
			if (data.type === 'state') setSnapshot(data.snapshot);
			if (data.type === 'select-tab') {
				if (data.followLatest) setSelectedSession(undefined);
				setTab(data.tab);
			}
			if (data.type === 'capability-inventory') setInventory(data);
			if (data.type === 'capability-saved') {
				setCapabilitySource('saved');
				setError(undefined);
				setCapabilityRevision((value) => value + 1);
				setTab('capabilities');
			}
			if (data.type === 'error') setError(data.message);
		};
		window.addEventListener('message', receive);
		post({ type: 'ready' });
		return () => window.removeEventListener('message', receive);
	}, []);

	return (
		<div className={styles.workbench}>
			<header className={styles.header}>
				<h1>CodeWiz 工作台</h1>
				<nav className={styles.tabs} aria-label="工作台分类">
					{tabs.map(({ id, label }) => (
						<Button key={id} aria-pressed={tab === id} onClick={() => selectTab(id)}>
							{label}
						</Button>
					))}
				</nav>
			</header>
			{error && (
				<div className={styles.errorBar} role="alert">
					<span>{error}</span>
					<button onClick={() => setError(undefined)}>关闭</button>
				</div>
			)}
			<main
				className={styles.viewport}
				tabIndex={0}
				aria-label={tabs.find(({ id }) => tab === id)?.label}
				key={tab}
			>
				{!snapshot ? (
					<Empty>正在连接 CodeWiz…</Empty>
				) : (
					<>
						{tab === 'sessions' && (
							<Sessions
								snapshot={snapshot}
								selectedId={selectedSession}
								selectSession={setSelectedSession}
								openArtifact={(id) => {
									setSelectedArtifact(id);
									selectTab('artifacts');
								}}
							/>
						)}
						{tab === 'capabilities' && (
							<>
								<nav className={`${styles.tabs} ${styles.capabilitySources}`} aria-label="能力来源">
									{(['codex', 'traex', 'gemini', 'saved'] as const).map((source) => (
										<Button
											key={source}
											aria-pressed={capabilitySource === source}
											onClick={() => setCapabilitySource(source)}
										>
											{source === 'saved' ? '已保存' : TASK_BACKEND_LABEL[source]}
										</Button>
									))}
								</nav>
								{capabilitySource === 'saved' ? (
									<Capabilities key={capabilityRevision} entries={snapshot.capabilities ?? []} />
								) : (
									<AgentInventory
										key={capabilitySource}
										agent={capabilitySource}
										state={inventory}
										refresh={() => post({ type: 'refresh-capability-inventory' })}
									/>
								)}
							</>
						)}
						{tab === 'activity' && <Activity tools={snapshot.tools} tasks={snapshot.tasks} />}
						{tab === 'artifacts' && (
							<Artifacts tasks={snapshot.tasks} initialId={selectedArtifact} />
						)}
						{tab === 'context' && (
							<Context
								entries={snapshot.editorContexts}
								tasks={snapshot.tasks}
								discussion={snapshot.discussion}
							/>
						)}
					</>
				)}
			</main>
		</div>
	);
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
