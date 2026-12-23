import React from 'react';
import clsx from 'clsx';
import { Badge, Button, StatusDot, TextInput } from '../../components/index.js';
import type { SwarmChannelItem, SwarmMemberItem } from '../../models/workbench.js';
import styles from './style.module.css';

export interface ChannelSidebarProps {
	channels: readonly SwarmChannelItem[];
	members: readonly SwarmMemberItem[];
	activeChannelId: string;
	filterMember?: string;
	onSelectChannel: (channelId: string) => void;
	onFilterMember: (memberName?: string) => void;
	onCreateChannel?: (name: string, description?: string) => void;
	className?: string;
}

export function ChannelSidebar({
	channels,
	members,
	activeChannelId,
	filterMember,
	onSelectChannel,
	onFilterMember,
	onCreateChannel,
	className,
}: ChannelSidebarProps) {
	const [creating, setCreating] = React.useState(false);
	const [name, setName] = React.useState('');
	const [description, setDescription] = React.useState('');

	const handleSubmit = (event: React.FormEvent) => {
		event.preventDefault();
		const cleaned = name.trim().replace(/^#/, '');
		if (!cleaned) {
			return;
		}
		onCreateChannel?.(cleaned, description.trim() || undefined);
		setName('');
		setDescription('');
		setCreating(false);
	};

	return (
		<aside className={clsx(styles.channelSidebar, className)} aria-label="蜂巢频道与成员筛选">
			<div className={styles.sectionHeader}>
				<h4 className={styles.sectionTitle}>频道</h4>
				{onCreateChannel ? (
					<Button
						size="sm"
						variant="ghost"
						aria-label="新建频道"
						onClick={() => setCreating((v) => !v)}
					>
						{creating ? '取消' : '+ 新建'}
					</Button>
				) : null}
			</div>

			{creating ? (
				<form className={styles.createForm} onSubmit={handleSubmit}>
					<TextInput
						placeholder="频道名，如 worktree-ui"
						value={name}
						onChange={setName}
						required
					/>
					<TextInput placeholder="说明（可选）" value={description} onChange={setDescription} />
					<div className={styles.formRow}>
						<Button size="sm" variant="primary" type="submit" disabled={!name.trim()}>
							创建
						</Button>
					</div>
				</form>
			) : null}

			<nav className={styles.channelList} aria-label="频道列表">
				{channels.map((channel) => {
					const active = channel.channelId === activeChannelId;
					return (
						<button
							key={channel.channelId}
							type="button"
							aria-current={active ? 'page' : undefined}
							className={clsx(styles.channelBtn, active && styles.channelBtnActive)}
							onClick={() => onSelectChannel(channel.channelId)}
						>
							<span className={styles.channelName}># {channel.name}</span>
							{channel.unreadCount && channel.unreadCount > 0 ? (
								<Badge tone="accent" size="sm">
									{channel.unreadCount}
								</Badge>
							) : channel.messageCount !== undefined ? (
								<Badge tone="neutral" size="sm">
									{channel.messageCount}
								</Badge>
							) : null}
						</button>
					);
				})}
			</nav>

			{members.length > 0 ? (
				<>
					<div className={styles.sectionHeader}>
						<h4 className={styles.sectionTitle}>按成员过滤</h4>
						{filterMember ? (
							<Button size="sm" variant="ghost" onClick={() => onFilterMember(undefined)}>
								清除
							</Button>
						) : null}
					</div>
					<div className={styles.memberFilterList} role="group" aria-label="按成员过滤消息">
						{members.map((member) => {
							const active = filterMember === member.name;
							return (
								<Button
									key={member.name}
									size="sm"
									variant="ghost"
									active={active}
									onClick={() => onFilterMember(active ? undefined : member.name)}
									iconLeft={<StatusDot status={member.state} />}
								>
									@{member.name}
								</Button>
							);
						})}
					</div>
				</>
			) : null}
		</aside>
	);
}
