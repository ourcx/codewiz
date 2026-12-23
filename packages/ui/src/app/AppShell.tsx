import React from 'react';
import clsx from 'clsx';
import {
	Badge as RadixBadge,
	Button as RadixButton,
	Card,
	Flex,
	IconButton,
	Popover,
	Text,
	TextField,
	Tooltip,
} from '@radix-ui/themes';
import {
	Blocks,
	Check,
	Clock,
	Folder,
	ListChecks,
	Maximize2,
	MessagesSquare,
	Minimize2,
	MonitorPlay,
	PanelLeft,
	PanelRight,
	Plus,
	Settings,
	Smartphone,
	X,
} from 'lucide-react';
import { CodeWizLogoIcon, EngineBrandIcon, SwarmHexIcon } from '../assets/index.js';
import {
	Badge,
	Button,
	EmptyState,
	Panel,
	StatusDot,
	Tabs,
	ThemeSwitcher,
	type TabItem,
} from '../components/index.js';
import { useBridge, useBridgeState, useConnectionStatus } from '../bridge/react.js';
import type { LayoutMode } from '../bridge/types.js';
import { selectWorkbenchState, type RemoteScope, type SkydiveMode } from '../models/workbench.js';
import { useTheme } from '../tokens/theme-provider.js';
import {
	BoardView,
	ChatFeed,
	ContextHubView,
	LiveScreenView,
	MentionGraph,
	RemoteControlView,
	RosterPanel,
	SwarmOverview,
	UnifiedComposer,
	type ComposerSubmitPayload,
	type SpawnMemberPayload,
} from '../views/index.js';
import styles from './style.module.css';

export type NavSection = 'swarm' | 'tasks' | 'context' | 'live' | 'remote' | 'settings';
export type SwarmPanelTab = 'overview' | 'board' | 'members' | 'graph';
export type InspectorTab = SwarmPanelTab;

export interface AppShellProps {
	layoutMode?: LayoutMode | 'auto';
	chromeMode?: 'standalone' | 'embedded';
	macInset?: boolean;
	topBarActions?: React.ReactNode;
	initialSection?: NavSection;
	className?: string;
}

const RAIL_TOOLS: ReadonlyArray<{
	id: Exclude<NavSection, 'swarm' | 'settings'>;
	label: string;
	icon: typeof Clock;
}> = [
	{ id: 'tasks', label: '自动化与任务', icon: Clock },
	{ id: 'context', label: '统一上下文', icon: Blocks },
	{ id: 'live', label: '实时画面', icon: MonitorPlay },
	{ id: 'remote', label: '远程控制', icon: Smartphone },
];

const SIDEBAR_TABS: readonly TabItem<NavSection>[] = [
	{ id: 'swarm', label: '对话' },
	{ id: 'tasks', label: '任务' },
	{ id: 'context', label: '上下文' },
	{ id: 'live', label: '画面' },
	{ id: 'settings', label: '设置' },
];

function useResolvedLayoutMode(
	requested: LayoutMode | 'auto',
	containerRef: React.RefObject<HTMLDivElement | null>,
): LayoutMode {
	const [detected, setDetected] = React.useState<LayoutMode>('desktop');

	React.useEffect(() => {
		if (requested !== 'auto') {
			return undefined;
		}
		const el = containerRef.current;
		const compute = (width: number) => {
			if (width < 520) {
				const coarse =
					typeof window !== 'undefined' &&
					typeof window.matchMedia === 'function' &&
					window.matchMedia('(pointer: coarse)').matches;
				setDetected(coarse ? 'mobile' : 'sidebar');
			} else if (width < 760) {
				setDetected('sidebar');
			} else {
				setDetected('desktop');
			}
		};
		compute(el?.clientWidth ?? (typeof window !== 'undefined' ? window.innerWidth : 1200));
		if (!el || typeof ResizeObserver === 'undefined') {
			return undefined;
		}
		const observer = new ResizeObserver((entries) => {
			const width = entries[0]?.contentRect.width;
			if (typeof width === 'number') {
				compute(width);
			}
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, [requested, containerRef]);

	return requested === 'auto' ? detected : requested;
}

export function AppShell({
	layoutMode = 'auto',
	chromeMode = 'standalone',
	macInset = false,
	topBarActions,
	initialSection = 'swarm',
	className,
}: AppShellProps) {
	const shellRef = React.useRef<HTMLDivElement | null>(null);
	const mode = useResolvedLayoutMode(layoutMode, shellRef);
	const bridge = useBridge();
	const rawState = useBridgeState();
	const connection = useConnectionStatus();
	const theme = useTheme();

	const view = React.useMemo(() => selectWorkbenchState(rawState), [rawState]);

	const [section, setSection] = React.useState<NavSection>(initialSection);
	const [swarmTab, setSwarmTab] = React.useState<SwarmPanelTab>('overview');
	const [railOpen, setRailOpen] = React.useState(true);
	const [swarmPaneOpen, setSwarmPaneOpen] = React.useState(true);
	const [swarmPaneExpanded, setSwarmPaneExpanded] = React.useState(false);
	const [activeChannelId, setActiveChannelId] = React.useState('general');
	const [filterMember, setFilterMember] = React.useState<string | undefined>(undefined);
	const [draftInsert, setDraftInsert] = React.useState<{ id: string; text: string } | undefined>(
		undefined,
	);
	const [newChannelOpen, setNewChannelOpen] = React.useState(false);
	const [newChannelName, setNewChannelName] = React.useState('');

	const activeChannel =
		view.channels.find((ch) => ch.channelId === activeChannelId) ?? view.channels[0];

	const workspaceLabel = view.workspaceRoot
		? (view.workspaceRoot.split(/[\\/]/).at(-1) ?? view.workspaceRoot)
		: 'codewiz';

	const persistedMessagesCount = React.useMemo(
		() => view.messages.filter((m) => !m.id.startsWith('stream_')).length,
		[view.messages],
	);

	const activeBackends = React.useMemo(() => {
		const seen = new Set<string>();
		const list: string[] = [];
		for (const member of view.members) {
			if (member.state === 'killed' || seen.has(member.backend)) {
				continue;
			}
			seen.add(member.backend);
			list.push(member.backend);
		}
		return list.slice(0, 4);
	}, [view.members]);

	const workingMemberCount = React.useMemo(
		() => view.members.filter((m) => m.state === 'working').length,
		[view.members],
	);

	const handleSend = (payload: ComposerSubmitPayload) => {
		const trimmed = payload.text.trim();
		if (trimmed.startsWith('/swarm')) {
			setSection('swarm');
			setSwarmPaneOpen(true);
			setSwarmTab('overview');
		} else if (trimmed.startsWith('/add')) {
			setSection('swarm');
			setSwarmPaneOpen(true);
			setSwarmTab('members');
		} else if (trimmed.startsWith('/skydive')) {
			const sub = trimmed.split(/\s+/)[1]?.toLowerCase() ?? 'start';
			if (sub !== 'stop' && sub !== 'off') {
				setSection('live');
			}
		}
		void bridge.dispatch({
			type: 'swarm/post',
			channelId: activeChannel?.channelId ?? 'general',
			text: payload.text,
			backend: payload.backend,
			permissionMode: payload.permissionMode,
		});
	};

	const handleSpawn = (payload: SpawnMemberPayload) => {
		void bridge.dispatch({
			type: 'swarm/spawn',
			name: payload.name,
			brief: payload.brief,
			backend: payload.backend,
			model: payload.model,
			workspace: payload.workspace,
		});
	};

	const handleApprove = (id: string, kind: 'tool' | 'task', taskId?: string) => {
		if (kind === 'task' && taskId) {
			void bridge.dispatch({
				type: 'task/approval-response',
				taskId,
				approvalId: id,
				approved: true,
			});
		} else {
			void bridge.dispatch({ type: 'tool/approval-response', requestId: id, approved: true });
		}
	};

	const handleDeny = (id: string, kind: 'tool' | 'task', taskId?: string) => {
		if (kind === 'task' && taskId) {
			void bridge.dispatch({
				type: 'task/approval-response',
				taskId,
				approvalId: id,
				approved: false,
			});
		} else {
			void bridge.dispatch({ type: 'tool/approval-response', requestId: id, approved: false });
		}
	};

	const handleAddContext = async () => {
		if (bridge.capabilities.editorSelection && bridge.invokeHost) {
			await bridge.invokeHost({ type: 'capture-editor-selection' });
			return;
		}
		if (bridge.capabilities.nativeFilePicker && bridge.invokeHost) {
			const files = await bridge.invokeHost<string[] | null>({
				type: 'pick-files',
				multiple: true,
			});
			if (Array.isArray(files)) {
				for (const path of files) {
					await bridge.dispatch({
						type: 'context/add',
						entry: { kind: 'file', label: path.split(/[\\/]/).at(-1) ?? path, path },
					});
				}
			}
		}
	};

	const handleCreateChannel = (event: React.FormEvent) => {
		event.preventDefault();
		const cleaned = newChannelName.trim().replace(/^#/, '');
		if (!cleaned) {
			return;
		}
		void bridge.dispatch({ type: 'swarm/create-channel', name: cleaned });
		setNewChannelName('');
		setNewChannelOpen(false);
		setActiveChannelId(cleaned);
		setSection('swarm');
	};

	const handleStartSkydive = (options: { fps: number; quality: number; mode: SkydiveMode }) => {
		void bridge.dispatch({ type: 'skydive/start', options });
	};

	const handleChangeSkydiveMode = (nextMode: SkydiveMode) => {
		void bridge.dispatch({
			type: 'skydive/mode',
			sessionId: view.skydive.sessionId ?? 'default',
			mode: nextMode,
		});
	};

	const handleSkydiveAction = (action: Record<string, unknown>) => {
		void bridge.dispatch({
			type: 'skydive/act',
			sessionId: view.skydive.sessionId ?? 'default',
			action,
		});
	};

	const composerNode = (
		<UnifiedComposer
			members={view.members}
			channels={view.channels}
			recentMessages={view.messages}
			attachments={view.contextHub.entries}
			isStreaming={view.isStreaming}
			canCaptureEditor={bridge.capabilities.editorSelection}
			canPickFiles={bridge.capabilities.nativeFilePicker}
			draftInsert={draftInsert}
			onSend={handleSend}
			onStop={() => void bridge.dispatch({ type: 'chat/stop' })}
			onAddContext={() => void handleAddContext()}
			onRemoveAttachment={(id) => void bridge.dispatch({ type: 'context/remove', id })}
		/>
	);

	const renderApprovalsList = () =>
		view.approvals.length === 0 ? null : (
			<Flex direction="column" gap="2" mb="4">
				{view.approvals.map((item) => (
					<Card key={item.id} size="1" variant="surface">
						<Flex direction="column" gap="2">
							<Flex align="center" justify="between" gap="2">
								<Text size="2" weight="medium">
									{item.title}
								</Text>
								<Badge tone="warning" size="sm">
									{item.kind === 'task' ? '任务审批' : '工具审批'}
								</Badge>
							</Flex>
							<Text size="1" color="gray">
								{item.summary}
							</Text>
							{item.commandOrTarget ? (
								<pre className={styles.codeBlock}>{item.commandOrTarget}</pre>
							) : null}
							<Flex gap="2" mt="1">
								<Button
									size="sm"
									variant="primary"
									iconLeft={<Check size={12} />}
									onClick={() => handleApprove(item.id, item.kind, item.taskId)}
								>
									批准
								</Button>
								<Button
									size="sm"
									variant="secondary"
									iconLeft={<X size={12} />}
									onClick={() => handleDeny(item.id, item.kind, item.taskId)}
								>
									拒绝
								</Button>
							</Flex>
						</Flex>
					</Card>
				))}
			</Flex>
		);

	const renderCenterContent = () => {
		switch (section) {
			case 'swarm':
				return (
					<ChatFeed
						channel={activeChannel}
						messages={view.messages}
						onMentionClick={(target) => {
							setDraftInsert({ id: `${Date.now()}-${target}`, text: `@${target}` });
						}}
						onQuickPrompt={(text) => {
							setDraftInsert({ id: `${Date.now()}-quick`, text });
						}}
						onOpenSwarm={() => {
							setSwarmPaneOpen(true);
							setSwarmTab('board');
						}}
						onApprove={handleApprove}
						onDeny={handleDeny}
					/>
				);

			case 'tasks':
				return (
					<div className={styles.sectionPad}>
						<div className={styles.measureWrap}>
							{renderApprovalsList()}
							{view.tasks.length === 0 ? (
								<EmptyState
									icon={<ListChecks size={18} strokeWidth={1.7} />}
									title="尚无后台任务"
									description="在对话中派发开发或验收任务后，工作树分支、变更文件与验证结果会实时汇总于此。"
									action={
										<Button size="sm" variant="secondary" onClick={() => setSection('swarm')}>
											返回对话
										</Button>
									}
								/>
							) : (
								<Flex direction="column" gap="3">
									{view.tasks.map((task) => (
										<Card key={task.taskId} size="2" variant="surface">
											<Flex direction="column" gap="2">
												<Flex align="center" justify="between" gap="3">
													<Text size="2" weight="medium">
														{task.goal}
													</Text>
													<Badge
														tone={
															task.status === 'completed'
																? 'success'
																: task.status === 'failed'
																	? 'danger'
																	: task.status === 'awaiting_approval'
																		? 'warning'
																		: 'accent'
														}
													>
														{task.status}
													</Badge>
												</Flex>
												<Text size="1" color="gray" style={{ fontFamily: 'var(--cw-font-mono)' }}>
													{task.backend}
													{task.model ? ` · ${task.model}` : ''}
													{task.worktreeBranch ? ` · ${task.worktreeBranch}` : ''}
													{task.changedFilesCount !== undefined
														? ` · ${task.changedFilesCount} 文件`
														: ''}
												</Text>
												{task.lastError ? (
													<Text size="1" color="red">
														{task.lastError}
													</Text>
												) : null}
												<Flex gap="2" mt="1" wrap="wrap">
													{task.worktreeBranch ? (
														<Button
															size="sm"
															variant="primary"
															onClick={() =>
																void bridge.dispatch({
																	type: 'task/merge-worktree',
																	taskId: task.taskId,
																})
															}
														>
															合并分支
														</Button>
													) : null}
													<Button
														size="sm"
														variant="secondary"
														onClick={() =>
															void bridge.dispatch({ type: 'task/review', taskId: task.taskId })
														}
													>
														发起验收
													</Button>
													<Button
														size="sm"
														variant="ghost"
														onClick={() =>
															void bridge.dispatch({ type: 'task/cancel', taskId: task.taskId })
														}
													>
														取消
													</Button>
												</Flex>
											</Flex>
										</Card>
									))}
								</Flex>
							)}
						</div>
					</div>
				);

			case 'context':
				return (
					<div className={styles.sectionPad}>
						<div className={styles.measureWrap}>
							<ContextHubView
								contextHub={view.contextHub}
								workspaceRoot={view.workspaceRoot}
								onAddFiles={
									bridge.capabilities.nativeFilePicker || bridge.capabilities.editorSelection
										? () => void handleAddContext()
										: undefined
								}
								onRemoveEntry={(id) => void bridge.dispatch({ type: 'context/remove', id })}
								onClearEntries={() => void bridge.dispatch({ type: 'context/clear' })}
								onCheckFreshness={() => void bridge.dispatch({ type: 'context/check-freshness' })}
								onToggleRule={(ruleId, enabled) =>
									void bridge.dispatch({ type: 'context/toggle-rule', ruleId, enabled })
								}
								onUpsertMemory={(key, value) =>
									void bridge.dispatch({ type: 'context/upsert-memory', key, value })
								}
								onDeleteMemory={(key) =>
									void bridge.dispatch({ type: 'context/delete-memory', key })
								}
							/>
						</div>
					</div>
				);

			case 'live':
				return (
					<LiveScreenView
						session={view.skydive}
						bridge={bridge}
						onStartSession={handleStartSkydive}
						onStopSession={(sessionId) => void bridge.dispatch({ type: 'skydive/stop', sessionId })}
						onChangeMode={handleChangeSkydiveMode}
						onEmergencyStop={() => void bridge.dispatch({ type: 'skydive/emergency-stop' })}
						onPointerAction={handleSkydiveAction}
						onKeyboardAction={handleSkydiveAction}
					/>
				);

			case 'remote':
				return (
					<div className={styles.sectionPad}>
						<div className={styles.measureWrap}>
							<RemoteControlView
								remote={view.remote}
								onToggleEnabled={(enabled) =>
									void bridge.dispatch({ type: 'remote/toggle', enabled })
								}
								onCreatePairing={(scopes: RemoteScope[]) =>
									void bridge.dispatch({ type: 'remote/pair', scopes })
								}
								onRevokeDevice={(deviceId) =>
									void bridge.dispatch({ type: 'remote/revoke', deviceId })
								}
								onRevokeAll={() => void bridge.dispatch({ type: 'remote/revoke' })}
							/>
						</div>
					</div>
				);

			case 'settings':
				return (
					<div className={styles.sectionPad}>
						<div className={styles.measureWrap}>
							<Flex direction="column" gap="4">
								<Panel title="外观">
									<ThemeSwitcher value={theme.mode} onChange={theme.setMode} />
								</Panel>
								<Panel title="运行环境">
									<Flex direction="column" gap="3">
										<StatusDot
											status={
												connection.status === 'connected'
													? 'success'
													: connection.status === 'error'
														? 'error'
														: 'warning'
											}
											label={`${connection.status} · ${bridge.capabilities.platform}`}
										/>
										{connection.error ? (
											<Text size="1" color="red">
												{connection.error}
											</Text>
										) : null}
										{bridge.capabilities.osPermissions && bridge.invokeHost ? (
											<Flex gap="2" wrap="wrap">
												<Button
													size="sm"
													variant="secondary"
													onClick={() =>
														void bridge.invokeHost?.({
															type: 'open-permission-settings',
															permission: 'screen-recording',
														})
													}
												>
													屏幕录制权限
												</Button>
												<Button
													size="sm"
													variant="secondary"
													onClick={() =>
														void bridge.invokeHost?.({
															type: 'open-permission-settings',
															permission: 'accessibility',
														})
													}
												>
													辅助功能权限
												</Button>
											</Flex>
										) : null}
									</Flex>
								</Panel>
							</Flex>
						</div>
					</div>
				);
		}
	};

	// Right-hand Google Antigravity Swarm Inspector Panel
	const renderSwarmSidePane = () => {
		const isLive = connection.status === 'connected';
		const tabs: ReadonlyArray<{ id: SwarmPanelTab; label: string; count?: number }> = [
			{ id: 'overview', label: 'Overview' },
			{ id: 'board', label: 'Board', count: persistedMessagesCount },
			{ id: 'members', label: 'Members', count: view.members.length },
			{ id: 'graph', label: 'Graph' },
		];

		return (
			<aside
				className={clsx(styles.swarmPane, swarmPaneExpanded && styles.swarmPaneExpanded)}
				aria-label="Swarm 蜂巢实况面板"
			>
				{/* Antigravity top tab strip */}
				<div className={styles.swarmPaneStrip} data-tauri-drag-region="">
					<Flex align="center" gap="1" className={styles.noDrag}>
						<div className={styles.swarmPaneActiveTab}>
							<SwarmHexIcon size={15} />
							<span>Swarm</span>
						</div>
						<Tooltip content="前往成员管理添加成员">
							<IconButton
								size="1"
								variant="ghost"
								color="gray"
								aria-label="新增成员"
								onClick={() => setSwarmTab('members')}
								style={{ cursor: 'pointer' }}
							>
								<Plus size={13} />
							</IconButton>
						</Tooltip>
					</Flex>

					<Flex align="center" gap="1" className={styles.noDrag}>
						<Tooltip content={swarmPaneExpanded ? '还原分屏' : '展开全宽'}>
							<IconButton
								size="1"
								variant="ghost"
								color="gray"
								aria-label={swarmPaneExpanded ? '还原分屏' : '展开全宽'}
								onClick={() => setSwarmPaneExpanded((v) => !v)}
								style={{ cursor: 'pointer' }}
							>
								{swarmPaneExpanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
							</IconButton>
						</Tooltip>
						<Tooltip content="关闭 Swarm 面板">
							<IconButton
								size="1"
								variant="ghost"
								color="gray"
								aria-label="关闭 Swarm 面板"
								onClick={() => {
									setSwarmPaneExpanded(false);
									setSwarmPaneOpen(false);
								}}
								style={{ cursor: 'pointer' }}
							>
								<X size={13} />
							</IconButton>
						</Tooltip>
					</Flex>
				</div>

				{/* Antigravity Swarm Title + Live indicator + underline tabs */}
				<div className={styles.swarmPaneHead}>
					<Flex align="center" justify="between" gap="3">
						<Text size="3" weight="bold" style={{ letterSpacing: '-0.015em' }}>
							{typeof rawState.swarmTitle === 'string' && rawState.swarmTitle.trim()
								? rawState.swarmTitle
								: `${workspaceLabel} Swarm`}
						</Text>
						<span className={styles.liveBadge}>
							<span className={clsx(styles.liveDot, !isLive && styles.liveDotOffline)} />
							<span>{isLive ? 'Live' : 'Offline'}</span>
						</span>
					</Flex>

					<nav className={styles.underlineTabs} aria-label="Swarm 面板视图">
						{tabs.map((tab) => {
							const active = swarmTab === tab.id;
							return (
								<button
									key={tab.id}
									type="button"
									aria-current={active ? 'page' : undefined}
									className={clsx(styles.underlineTab, active && styles.underlineTabActive)}
									onClick={() => setSwarmTab(tab.id)}
								>
									<span>{tab.label}</span>
									{tab.count !== undefined && tab.count > 0 ? (
										<span className={styles.underlineTabCount}>{tab.count}</span>
									) : null}
								</button>
							);
						})}
					</nav>
				</div>

				{/* Tab body */}
				<div className={styles.swarmPaneBody}>
					{swarmTab === 'overview' ? (
						<SwarmOverview
							members={view.members}
							tasks={view.tasks}
							channels={view.channels}
							messages={view.messages}
							onSelectMember={(name) => {
								setFilterMember(name);
								setSwarmTab('board');
							}}
							onOpenBoard={() => setSwarmTab('board')}
							onOpenTasks={() => setSection('tasks')}
							onRunCommand={(cmd, autoSend) => {
								if (autoSend) {
									handleSend({ text: cmd, backend: 'pi', permissionMode: 'full-access' });
								} else {
									setSection('swarm');
									setDraftInsert({ id: `${Date.now()}-cmd`, text: cmd });
								}
							}}
						/>
					) : null}

					{swarmTab === 'board' ? (
						<BoardView
							channel={activeChannel}
							messages={view.messages}
							members={view.members}
							filterMember={filterMember}
							onFilterMember={(member) => setFilterMember(member)}
							onClearFilter={() => setFilterMember(undefined)}
							onMentionClick={(target) => {
								setDraftInsert({ id: `${Date.now()}-${target}`, text: `@${target}` });
							}}
							onApprove={handleApprove}
							onDeny={handleDeny}
						/>
					) : null}

					{swarmTab === 'members' ? (
						<RosterPanel
							members={view.members}
							onWakeMember={(name) =>
								void bridge.dispatch({
									type: 'swarm/post',
									channelId: activeChannel?.channelId ?? 'general',
									text: `@${name} 请汇报当前进度`,
								})
							}
							onSwitchModel={(name, backend) =>
								void bridge.dispatch({ type: 'swarm/switch-model', name, backend })
							}
							onKillMember={(name) => void bridge.dispatch({ type: 'swarm/kill', name })}
							onSpawnMember={handleSpawn}
							onSelectMember={(name) => {
								setFilterMember(name);
								setSwarmTab('board');
							}}
						/>
					) : null}

					{swarmTab === 'graph' ? (
						<MentionGraph
							members={view.members}
							messages={view.messages}
							selectedMember={filterMember}
							onSelectMember={(name) => {
								setFilterMember((cur) => (cur === name ? undefined : name));
								setSwarmTab('board');
							}}
						/>
					) : null}
				</div>
			</aside>
		);
	};

	const showComposer = section === 'swarm' || section === 'tasks';
	const connectionDotStatus =
		connection.status === 'connected'
			? 'success'
			: connection.status === 'error'
				? 'error'
				: 'warning';

	if (mode === 'mobile') {
		return (
			<div ref={shellRef} className={clsx(styles.shell, className)} data-layout="mobile">
				{view.approvals.length > 0 ? (
					<div className={styles.mobileApprovalBanner} role="status">
						<Text size="2" weight="medium">
							{view.approvals.length} 项待审批
						</Text>
						<Button size="sm" variant="primary" onClick={() => setSection('tasks')}>
							处理
						</Button>
					</div>
				) : null}
				<main className={styles.mainViewport}>{renderCenterContent()}</main>
				{showComposer ? composerNode : null}
				<nav className={styles.mobileNav} aria-label="移动端主导航">
					{(
						[
							{ id: 'swarm', label: '对话', icon: MessagesSquare },
							{ id: 'tasks', label: '任务', icon: ListChecks },
							{ id: 'live', label: '画面', icon: MonitorPlay },
							{ id: 'remote', label: '远程', icon: Smartphone },
						] as const
					).map((item) => {
						const Icon = item.icon;
						return (
							<button
								key={item.id}
								type="button"
								aria-current={section === item.id ? 'page' : undefined}
								className={clsx(
									styles.mobileNavBtn,
									section === item.id && styles.mobileNavBtnActive,
								)}
								onClick={() => setSection(item.id)}
							>
								<Icon size={17} strokeWidth={1.75} />
								<span>{item.label}</span>
							</button>
						);
					})}
				</nav>
			</div>
		);
	}

	if (mode === 'sidebar') {
		return (
			<div ref={shellRef} className={clsx(styles.shell, className)} data-layout="sidebar">
				<header className={styles.sidebarHeader}>
					<Tabs
						variant="underline"
						ariaLabel="侧栏导航"
						items={SIDEBAR_TABS.map((tab) =>
							tab.id === 'tasks'
								? { ...tab, count: view.approvals.length, attention: view.approvals.length > 0 }
								: tab,
						)}
						value={section}
						onChange={setSection}
					/>
					<StatusDot status={connectionDotStatus} />
				</header>
				<div className={styles.sidebarBody}>
					<main className={styles.mainViewport}>{renderCenterContent()}</main>
					{showComposer ? composerNode : null}
				</div>
			</div>
		);
	}

	return (
		<div ref={shellRef} className={clsx(styles.shell, className)} data-layout="desktop">
			<div className={styles.desktopGrid}>
				{/* Left Antigravity Rail */}
				{railOpen ? (
					<aside className={styles.rail} aria-label="主导航栏">
						<div
							className={clsx(styles.railTopBar, macInset && styles.railTopBarMac)}
							data-tauri-drag-region=""
						>
							<div className={styles.railBrand}>
								<CodeWizLogoIcon size={18} />
								<span className={styles.railBrandWordmark}>CodeWiz</span>
							</div>
							<Flex align="center" gap="1" className={styles.noDrag}>
								<Tooltip content="收起侧栏">
									<IconButton
										size="1"
										variant="ghost"
										color="gray"
										aria-label="收起侧栏"
										onClick={() => setRailOpen(false)}
										style={{ cursor: 'pointer' }}
									>
										<PanelLeft size={14} strokeWidth={1.75} />
									</IconButton>
								</Tooltip>
							</Flex>
						</div>

						<div className={styles.railScroll}>
							<div className={styles.railSection}>
								<Popover.Root open={newChannelOpen} onOpenChange={setNewChannelOpen}>
									<Popover.Trigger>
										<button type="button" className={styles.railItem}>
											<Plus size={14} strokeWidth={1.8} className={styles.railIcon} />
											<span>新建对话</span>
										</button>
									</Popover.Trigger>
									<Popover.Content size="1" style={{ width: 228 }}>
										<form onSubmit={handleCreateChannel}>
											<Flex direction="column" gap="2">
												<TextField.Root
													size="1"
													placeholder="新频道/话题名，如 review"
													value={newChannelName}
													onChange={(e) => setNewChannelName(e.target.value)}
													autoFocus
												/>
												<Flex justify="end" gap="1">
													<RadixButton
														size="1"
														variant="ghost"
														color="gray"
														type="button"
														onClick={() => setNewChannelOpen(false)}
													>
														取消
													</RadixButton>
													<RadixButton
														size="1"
														variant="solid"
														color="blue"
														type="submit"
														disabled={!newChannelName.trim()}
													>
														创建
													</RadixButton>
												</Flex>
											</Flex>
										</form>
									</Popover.Content>
								</Popover.Root>

								{RAIL_TOOLS.map((item) => {
									const Icon = item.icon;
									const active = section === item.id;
									const badgeCount =
										item.id === 'tasks'
											? view.approvals.length || view.tasks.length
											: item.id === 'remote'
												? view.remote.devices.filter((d) => d.connected).length
												: 0;
									return (
										<button
											key={item.id}
											type="button"
											aria-current={active ? 'page' : undefined}
											className={clsx(styles.railItem, active && styles.railItemActive)}
											onClick={() => setSection(item.id)}
										>
											<Icon size={14} strokeWidth={1.75} className={styles.railIcon} />
											<span className={styles.railLabel}>{item.label}</span>
											{badgeCount > 0 ? (
												<RadixBadge
													size="1"
													radius="full"
													variant="soft"
													color={
														item.id === 'tasks' && view.approvals.length > 0 ? 'amber' : 'gray'
													}
												>
													{badgeCount}
												</RadixBadge>
											) : null}
										</button>
									);
								})}
							</div>

							<div className={styles.railProjects}>
								<div className={styles.railGroupHeading}>项目</div>
								<div className={styles.projectHeader} title={view.workspaceRoot}>
									<Folder size={13} strokeWidth={1.75} className={styles.railIcon} />
									<span className={styles.railLabel}>{workspaceLabel}</span>
								</div>

								<div className={styles.channelTree}>
									{view.channels.map((ch) => {
										const active =
											section === 'swarm' &&
											ch.channelId === (activeChannel?.channelId ?? 'general');
										const isGeneral = ch.name === 'general';
										return (
											<button
												key={ch.channelId}
												type="button"
												aria-current={active ? 'page' : undefined}
												className={clsx(styles.channelRow, active && styles.railItemActive)}
												onClick={() => {
													setActiveChannelId(ch.channelId);
													setSection('swarm');
												}}
											>
												<span className={styles.channelLabelWrap}>
													{isGeneral ? (
														<SwarmHexIcon size={12} />
													) : (
														<span className={styles.channelHash}>#</span>
													)}
													<span className={styles.railLabel}>
														{isGeneral ? 'CodeWiz Swarm' : ch.name}
													</span>
												</span>
												{ch.messageCount !== undefined && ch.messageCount > 0 ? (
													<span className={styles.channelMeta}>{ch.messageCount}</span>
												) : active ? (
													<span className={styles.activeDot} />
												) : null}
											</button>
										);
									})}
								</div>
							</div>
						</div>

						<div className={styles.railFooter}>
							<button
								type="button"
								className={clsx(styles.railItem, section === 'settings' && styles.railItemActive)}
								onClick={() => setSection('settings')}
							>
								<Settings size={14} strokeWidth={1.75} className={styles.railIcon} />
								<span>设置</span>
							</button>
							{chromeMode === 'standalone' ? (
								<ThemeSwitcher value={theme.mode} onChange={theme.setMode} compact />
							) : null}
						</div>
					</aside>
				) : null}

				{/* Center Antigravity Conversation Canvas */}
				{!swarmPaneExpanded ? (
					<div className={styles.centerColumn}>
						<header
							className={clsx(styles.centerTopBar, !railOpen && macInset && styles.centerTopBarMac)}
							data-tauri-drag-region=""
						>
							<Flex align="center" gap="2" minWidth="0" className={styles.noDrag}>
								{!railOpen ? (
									<>
										<Tooltip content="展开侧栏">
											<IconButton
												size="1"
												variant="ghost"
												color="gray"
												aria-label="展开侧栏"
												onClick={() => setRailOpen(true)}
												style={{ cursor: 'pointer' }}
											>
												<PanelLeft size={14} strokeWidth={1.75} />
											</IconButton>
										</Tooltip>
										<CodeWizLogoIcon size={16} />
									</>
								) : null}
								<span className={styles.breadcrumbRoot}>{workspaceLabel}</span>
								<span className={styles.breadcrumbSlash}>/</span>
								<span className={styles.breadcrumbCurrent}>
									{section === 'swarm'
										? activeChannel?.name === 'general'
											? 'Swarm Session'
											: `#${activeChannel?.name}`
										: section === 'tasks'
											? '自动化与任务'
											: section === 'context'
												? '统一上下文'
												: section === 'live'
													? '实时画面'
													: section === 'remote'
														? '远程控制'
														: '设置'}
								</span>
								{section === 'swarm' && activeBackends.length > 0 ? (
									<Tooltip
										content={`活跃引擎：${activeBackends.join(' · ')}${workingMemberCount > 0 ? `（${workingMemberCount} 运行中）` : ''}`}
									>
										<button
											type="button"
											className={styles.engineCluster}
											onClick={() => {
												setSwarmPaneOpen(true);
												setSwarmTab('members');
											}}
										>
											{activeBackends.map((backend) => (
												<span key={backend} className={styles.engineClusterIcon}>
													<EngineBrandIcon backend={backend} size={12} />
												</span>
											))}
											{workingMemberCount > 0 ? (
												<span className={styles.engineClusterCount}>{workingMemberCount}</span>
											) : null}
										</button>
									</Tooltip>
								) : null}
							</Flex>

							<Flex align="center" gap="2" flexShrink="0" className={styles.noDrag}>
								{view.approvals.length > 0 ? (
									<RadixButton
										size="1"
										variant="soft"
										color="amber"
										onClick={() => setSection('tasks')}
										style={{ cursor: 'pointer' }}
									>
										待审批 {view.approvals.length}
									</RadixButton>
								) : null}

								{topBarActions}

								<Tooltip content={swarmPaneOpen ? '隐藏 Swarm 面板' : '打开 Swarm 面板'}>
									<IconButton
										size="1"
										variant={swarmPaneOpen ? 'soft' : 'ghost'}
										color={swarmPaneOpen ? 'blue' : 'gray'}
										aria-label={swarmPaneOpen ? '隐藏 Swarm 面板' : '打开 Swarm 面板'}
										onClick={() => setSwarmPaneOpen((v) => !v)}
										style={{ cursor: 'pointer' }}
									>
										<PanelRight size={14} strokeWidth={1.75} />
									</IconButton>
								</Tooltip>
							</Flex>
						</header>

						<main className={styles.mainViewport}>{renderCenterContent()}</main>
						{showComposer ? composerNode : null}
					</div>
				) : null}

				{/* Right Antigravity Swarm Panel */}
				{swarmPaneOpen ? renderSwarmSidePane() : null}
			</div>
		</div>
	);
}
