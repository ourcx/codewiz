import React from 'react';
import clsx from 'clsx';
import { Flex, Text } from '@radix-ui/themes';
import {
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	CircleDot,
	MonitorPlay,
	Sparkles,
	Terminal,
	Users,
} from 'lucide-react';
import { AgentAvatar, EngineBrandIcon } from '../../assets/index.js';
import type {
	SwarmChannelItem,
	SwarmMemberItem,
	SwarmMessageItem,
	TaskSummaryItem,
} from '../../models/workbench.js';
import styles from './style.module.css';

export interface SwarmOverviewProps {
	members: readonly SwarmMemberItem[];
	tasks: readonly TaskSummaryItem[];
	channels: readonly SwarmChannelItem[];
	messages: readonly SwarmMessageItem[];
	onSelectMember?: (name: string) => void;
	onOpenBoard?: () => void;
	onOpenTasks?: () => void;
	onRunCommand?: (command: string, autoSend?: boolean) => void;
}

const SWARM_LAUNCH_PRESETS: ReadonlyArray<{
	cmd: string;
	title: string;
	desc: string;
	autoSend?: boolean;
	kind: 'swarm' | 'add' | 'skydive';
}> = [
	{
		cmd: '/swarm 分析当前仓库结构，拆分并行任务并交叉验收',
		title: '/swarm 启动蜂巢协作',
		desc: '拉起 Coder + Verifier 并由 Coordinator 统筹',
		autoSend: false,
		kind: 'swarm',
	},
	{
		cmd: '/add coder traex ',
		title: '/add 添加异构成员',
		desc: '指定 Codex / TraeX / Gemini 成员并行工作',
		autoSend: false,
		kind: 'add',
	},
	{
		cmd: '/skydive start',
		title: '/skydive 启动实时控屏',
		desc: '实时画面流、AI 落点叠加与随时人工接管',
		autoSend: true,
		kind: 'skydive',
	},
];

function formatMemberDisplayName(member: SwarmMemberItem): string {
	return member.name === 'coordinator' ? 'Coordinator' : `@${member.name}`;
}

export function SwarmOverview({
	members,
	tasks,
	channels,
	messages,
	onSelectMember,
	onOpenBoard,
	onOpenTasks,
	onRunCommand,
}: SwarmOverviewProps) {
	const [tasksExpanded, setTasksExpanded] = React.useState(false);

	const completedTasks = tasks.filter((t) => t.status === 'completed').length;
	const totalTasks = tasks.length;
	const progressPct = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 100;

	const workingCount = members.filter((m) => m.state === 'working').length;
	const nonStreamMessages = React.useMemo(
		() => messages.filter((m) => !m.id.startsWith('stream_')),
		[messages],
	);

	return (
		<div className={styles.overviewRoot}>
			{/* Summary collapsible pill matching Antigravity "X of Y tasks done" */}
			<div className={styles.overviewSummaryCard}>
				<button
					type="button"
					className={styles.overviewSummaryTrigger}
					aria-expanded={tasksExpanded}
					onClick={() => setTasksExpanded((v) => !v)}
				>
					<Flex align="center" gap="2" minWidth="0">
						{workingCount > 0 ? (
							<CircleDot size={15} className={styles.statusBlueIcon} />
						) : (
							<CheckCircle2 size={15} className={styles.statusGreenIcon} />
						)}
						<Text size="2" weight="medium" truncate>
							{totalTasks > 0
								? `${completedTasks} of ${totalTasks} tasks done`
								: workingCount > 0
									? `${workingCount} 个成员正在协作执行`
									: nonStreamMessages.length > 0
										? `蜂巢已就绪 · ${nonStreamMessages.length} 条记录`
										: '蜂巢待命中'}
						</Text>
					</Flex>
					<Flex align="center" gap="2" flexShrink="0">
						{totalTasks > 0 ? (
							<span className={styles.overviewSummaryMeta}>{progressPct}%</span>
						) : null}
						{tasksExpanded ? (
							<ChevronDown size={14} className={styles.mutedIcon} />
						) : (
							<ChevronRight size={14} className={styles.mutedIcon} />
						)}
					</Flex>
				</button>

				{tasksExpanded ? (
					<div className={styles.overviewSummaryBody}>
						{tasks.length === 0 ? (
							<Text size="1" color="gray">
								暂无拆分子任务，发送需求后协调者会自动规划与派发。
							</Text>
						) : (
							tasks.map((task) => (
								<div key={task.taskId} className={styles.overviewTaskLine}>
									<span
										className={
											task.status === 'completed'
												? styles.dotGreen
												: task.status === 'failed'
													? styles.dotRed
													: styles.dotBlue
										}
									/>
									<Text size="1" truncate style={{ flex: 1 }}>
										{task.goal}
									</Text>
									<span className={styles.enginePillSubtle}>
										<EngineBrandIcon backend={task.backend} size={11} />
										<span>{task.backend}</span>
									</span>
								</div>
							))
						)}
					</div>
				) : null}
			</div>

			{/* Threads section */}
			<div className={styles.overviewSection}>
				<div className={styles.overviewSectionHeader}>
					<span className={styles.overviewSectionLabel}>Threads</span>
				</div>
				<div className={styles.overviewGroupCard}>
					<button
						type="button"
						className={styles.threadRow}
						onClick={totalTasks > 0 ? onOpenTasks : onOpenBoard}
					>
						<Flex align="center" gap="2" minWidth="0">
							<span className={workingCount > 0 ? styles.dotBlue : styles.dotGreen} />
							<Text size="2" weight="medium" truncate>
								{totalTasks > 0 ? 'Tasks' : `#${channels[0]?.name ?? 'general'}`}
							</Text>
							<Text size="1" color="gray" style={{ flexShrink: 0 }}>
								{workingCount > 0
									? 'Working'
									: totalTasks > 0 && completedTasks === totalTasks
										? 'Done'
										: `${nonStreamMessages.length} posts`}
							</Text>
						</Flex>

						<Flex align="center" gap="2" flexShrink="0">
							{totalTasks > 0 ? (
								<>
									<div className={styles.progressTrack} aria-hidden="true">
										<div
											className={clsx(
												styles.progressFill,
												workingCount > 0 &&
													completedTasks < totalTasks &&
													styles.progressFillActive,
											)}
											style={{ width: `${progressPct}%` }}
										/>
									</div>
									<span className={styles.progressCounter}>
										{completedTasks}/{totalTasks}
									</span>
								</>
							) : null}
							<ChevronRight size={13} className={styles.mutedIcon} />
						</Flex>
					</button>
				</div>
			</div>

			{/* The team section */}
			<div className={styles.overviewSection}>
				<div className={styles.overviewSectionHeader}>
					<span className={styles.overviewSectionLabel}>The team</span>
					{members.length > 0 ? (
						<span className={styles.overviewSectionCount}>{members.length}</span>
					) : null}
				</div>
				{members.length === 0 ? (
					<div className={styles.overviewEmptyHint}>
						<Users size={15} className={styles.mutedIcon} />
						<Text size="1" color="gray">
							发送消息后将自动激活 Coordinator 团队
						</Text>
					</div>
				) : (
					<div className={styles.teamList}>
						{members.map((member) => {
							const lastMsg = [...nonStreamMessages]
								.reverse()
								.find((m) => m.author === member.name && m.kind !== 'system');
							const summaryText = lastMsg
								? lastMsg.text.replace(/\s+/g, ' ').trim()
								: member.worktreeBranch
									? `worktree · ${member.worktreeBranch}`
									: `${member.role} · ${member.state}`;

							return (
								<button
									key={member.name}
									type="button"
									className={clsx(styles.teamCard, member.stalled && styles.memberCardStalled)}
									onClick={() => onSelectMember?.(member.name)}
								>
									<AgentAvatar
										name={member.name}
										role={member.role}
										backend={member.backend}
										state={member.state}
										size={42}
										showStatusDot
									/>
									<div className={styles.teamCardInfo}>
										<div className={styles.teamCardHeader}>
											<span className={styles.teamMemberName}>
												{formatMemberDisplayName(member)}
											</span>
											<span
												className={styles.enginePill}
												title={`Engine: ${member.backend}${member.model ? ` (${member.model})` : ''}`}
											>
												<EngineBrandIcon backend={member.backend} size={12} />
												<span>{member.backend}</span>
											</span>
											{member.stalled ? (
												<span className={styles.teamStateWarn}>stalled</span>
											) : member.state === 'working' ? (
												<span className={styles.teamStateWorking}>working</span>
											) : null}
										</div>
										<span className={styles.teamSummary}>{summaryText}</span>
									</div>
								</button>
							);
						})}
					</div>
				)}
			</div>

			{/* Command Launchpad: start Swarm / add workers / launch Skydive via commands */}
			{onRunCommand ? (
				<div className={styles.overviewSection}>
					<div className={styles.overviewSectionHeader}>
						<span className={styles.overviewSectionLabel}>Quick commands</span>
					</div>
					<div className={styles.overviewGroupCard}>
						{SWARM_LAUNCH_PRESETS.map((preset) => (
							<button
								key={preset.title}
								type="button"
								className={styles.commandPresetRow}
								onClick={() => onRunCommand(preset.cmd, preset.autoSend)}
							>
								<span className={styles.commandPresetIcon}>
									{preset.kind === 'swarm' ? (
										<Sparkles size={13} />
									) : preset.kind === 'skydive' ? (
										<MonitorPlay size={13} />
									) : (
										<Terminal size={13} />
									)}
								</span>
								<span className={styles.commandPresetBody}>
									<span className={styles.commandPresetTitle}>{preset.title}</span>
									<span className={styles.commandPresetDesc}>{preset.desc}</span>
								</span>
								<ChevronRight size={13} className={styles.mutedIcon} />
							</button>
						))}
					</div>
				</div>
			) : null}
		</div>
	);
}
