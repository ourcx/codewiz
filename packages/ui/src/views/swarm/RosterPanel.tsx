import React from 'react';
import clsx from 'clsx';
import { Button as RadixButton, Dialog, Flex, IconButton, Tooltip } from '@radix-ui/themes';
import { ArrowLeftRight, Play, Plus, Trash2, Users } from 'lucide-react';
import { AgentAvatar, EngineBrandIcon } from '../../assets/index.js';
import {
	Badge,
	EmptyState,
	SelectField,
	Textarea,
	TextInput,
	type BadgeTone,
} from '../../components/index.js';
import type {
	AgentBackendId,
	SwarmMemberItem,
	WorkspaceIsolationMode,
} from '../../models/workbench.js';
import styles from './style.module.css';

export interface SpawnMemberPayload {
	name: string;
	brief: string;
	backend: AgentBackendId;
	model?: string;
	workspace: WorkspaceIsolationMode;
}

export interface RosterPanelProps {
	members: readonly SwarmMemberItem[];
	onWakeMember?: (name: string) => void;
	onSwitchModel?: (name: string, backend: AgentBackendId) => void;
	onKillMember?: (name: string) => void;
	onSpawnMember?: (payload: SpawnMemberPayload) => void;
	onSelectMember?: (name: string) => void;
	className?: string;
}

const BACKEND_OPTIONS = [
	{ value: 'pi', label: 'Pi（默认内核）' },
	{ value: 'codex', label: 'Codex' },
	{ value: 'gemini', label: 'Gemini' },
	{ value: 'traex', label: 'TraeX' },
] as const;

const WORKSPACE_OPTIONS = [
	{ value: 'inherit', label: '共享工作区（inherit）' },
	{ value: 'share', label: '独立 Worktree（share）' },
	{ value: 'branch', label: '独立分支克隆（branch）' },
] as const;

const STATE_META: Record<SwarmMemberItem['state'], { label: string; tone: BadgeTone }> = {
	waiting: { label: 'waiting', tone: 'success' },
	working: { label: 'working', tone: 'accent' },
	stopped: { label: 'stopped', tone: 'neutral' },
	killed: { label: 'killed', tone: 'danger' },
};

export function RosterPanel({
	members,
	onWakeMember,
	onSwitchModel,
	onKillMember,
	onSpawnMember,
	onSelectMember,
	className,
}: RosterPanelProps) {
	const [dialogOpen, setDialogOpen] = React.useState(false);
	const [name, setName] = React.useState('');
	const [backend, setBackend] = React.useState<AgentBackendId>('pi');
	const [model, setModel] = React.useState('');
	const [workspace, setWorkspace] = React.useState<WorkspaceIsolationMode>('share');
	const [brief, setBrief] = React.useState('');

	const handleSpawn = (event: React.FormEvent) => {
		event.preventDefault();
		const cleaned = name.trim().toLowerCase();
		if (!cleaned || !brief.trim()) {
			return;
		}
		onSpawnMember?.({
			name: cleaned,
			backend,
			model: model.trim() || undefined,
			workspace,
			brief: brief.trim(),
		});
		setName('');
		setModel('');
		setBrief('');
		setDialogOpen(false);
	};

	const spawnDialog = onSpawnMember ? (
		<Dialog.Root open={dialogOpen} onOpenChange={setDialogOpen}>
			<Dialog.Trigger>
				<RadixButton size="1" variant="soft" color="gray" style={{ cursor: 'pointer' }}>
					<Plus size={13} />
					新增成员
				</RadixButton>
			</Dialog.Trigger>
			<Dialog.Content maxWidth="420px">
				<Dialog.Title size="3">新增蜂巢成员</Dialog.Title>
				<Dialog.Description size="1" color="gray" mb="3">
					为成员分配清晰职责与隔离模式，创建后会通过消息板自动唤醒执行。
				</Dialog.Description>
				<form onSubmit={handleSpawn}>
					<Flex direction="column" gap="3">
						<TextInput
							label="成员名"
							placeholder="如 verifier-ui（小写字母、数字或连字符）"
							value={name}
							onChange={setName}
							required
							autoFocus
						/>
						<Flex gap="2">
							<div style={{ flex: 1 }}>
								<SelectField
									label="后端"
									value={backend}
									options={BACKEND_OPTIONS}
									onChange={(v) => setBackend(v as AgentBackendId)}
								/>
							</div>
							<div style={{ flex: 1 }}>
								<SelectField
									label="工作区"
									value={workspace}
									options={WORKSPACE_OPTIONS}
									onChange={(v) => setWorkspace(v as WorkspaceIsolationMode)}
								/>
							</div>
						</Flex>
						<TextInput
							label="指定模型（可选）"
							placeholder="留空使用默认模型"
							value={model}
							onChange={setModel}
						/>
						<Textarea
							label="职责与完成标准"
							placeholder="写明负责范围、禁止修改的文件与验收标准…"
							value={brief}
							onChange={setBrief}
							rows={3}
							required
						/>
						<Flex justify="end" gap="2" mt="2">
							<Dialog.Close>
								<RadixButton size="2" variant="ghost" color="gray" type="button">
									取消
								</RadixButton>
							</Dialog.Close>
							<RadixButton
								size="2"
								variant="solid"
								color="indigo"
								type="submit"
								disabled={!name.trim() || !brief.trim()}
							>
								启动成员
							</RadixButton>
						</Flex>
					</Flex>
				</form>
			</Dialog.Content>
		</Dialog.Root>
	) : null;

	return (
		<div className={clsx(styles.rosterRoot, className)}>
			{members.length === 0 ? (
				<EmptyState
					icon={<Users size={17} strokeWidth={1.7} />}
					title="尚无活跃成员"
					description="发送消息将自动唤醒 Pi Coordinator，也可手动添加专职成员。"
					action={spawnDialog}
				/>
			) : (
				<Flex direction="column" gap="2">
					{spawnDialog ? (
						<Flex align="center" justify="between" mb="1">
							<span className={styles.overviewSectionLabel}>Active roster · {members.length}</span>
							{spawnDialog}
						</Flex>
					) : null}

					{members.map((member) => {
						const stateMeta = STATE_META[member.state];
						const alive = member.state !== 'killed';
						const nextBackend: AgentBackendId = member.backend === 'pi' ? 'codex' : 'pi';
						return (
							<div
								key={member.name}
								className={clsx(styles.rosterCard, member.stalled && styles.memberCardStalled)}
							>
								<div className={styles.rosterCardMain}>
									<AgentAvatar
										name={member.name}
										role={member.role}
										backend={member.backend}
										state={member.state}
										size={36}
										showStatusDot
									/>

									<div className={styles.rosterCardBody}>
										<div className={styles.rosterCardTop}>
											<button
												type="button"
												className={styles.rosterNameBtn}
												onClick={() => onSelectMember?.(member.name)}
											>
												{member.name === 'coordinator' ? 'Coordinator' : `@${member.name}`}
											</button>
											<Badge tone={member.stalled ? 'warning' : stateMeta.tone} size="sm">
												{member.stalled ? 'stalled' : stateMeta.label}
											</Badge>
										</div>

										<div className={styles.rosterMetaRow}>
											<span className={styles.enginePill}>
												<EngineBrandIcon backend={member.backend} size={12} />
												<span>{member.backend}</span>
											</span>
											<Badge tone="neutral" size="sm">
												{member.role}
											</Badge>
											{member.model ? (
												<Badge tone="neutral" size="sm">
													{member.model}
												</Badge>
											) : null}
											{member.worktreeBranch ? (
												<Badge tone="accent" size="sm">
													{member.worktreeBranch}
												</Badge>
											) : null}
										</div>
									</div>
								</div>

								{alive ? (
									<div className={styles.rosterActions}>
										{onWakeMember ? (
											<Tooltip content="唤醒成员">
												<IconButton
													size="1"
													variant="ghost"
													color="gray"
													onClick={() => onWakeMember(member.name)}
													style={{ cursor: 'pointer' }}
												>
													<Play size={12} />
												</IconButton>
											</Tooltip>
										) : null}
										{onSwitchModel ? (
											<Tooltip content={`切换至 ${nextBackend}`}>
												<IconButton
													size="1"
													variant="ghost"
													color="gray"
													onClick={() => onSwitchModel(member.name, nextBackend)}
													style={{ cursor: 'pointer' }}
												>
													<ArrowLeftRight size={12} />
												</IconButton>
											</Tooltip>
										) : null}
										{onKillMember && member.role !== 'coordinator' ? (
											<Tooltip content="终止成员">
												<IconButton
													size="1"
													variant="ghost"
													color="red"
													onClick={() => onKillMember(member.name)}
													style={{ cursor: 'pointer' }}
												>
													<Trash2 size={12} />
												</IconButton>
											</Tooltip>
										) : null}
									</div>
								) : null}
							</div>
						);
					})}
				</Flex>
			)}
		</div>
	);
}
