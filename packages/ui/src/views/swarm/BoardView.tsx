import React from 'react';
import clsx from 'clsx';
import { IconButton, Popover, Text, Tooltip } from '@radix-ui/themes';
import { ArrowDown, ArrowRight, ChevronDown, ChevronUp, Filter, Search, X } from 'lucide-react';
import { AgentAvatar, EngineBrandIcon } from '../../assets/index.js';
import { EmptyState } from '../../components/index.js';
import type {
	SwarmChannelItem,
	SwarmMemberItem,
	SwarmMessageItem,
} from '../../models/workbench.js';
import { parseMessageTokens } from '../../utils/swarm-helpers.js';
import { ToolResultCard } from '../tools/ToolResultCard.js';
import styles from './style.module.css';

export interface BoardViewProps {
	channel?: SwarmChannelItem;
	messages: readonly SwarmMessageItem[];
	members?: readonly SwarmMemberItem[];
	filterMember?: string;
	heroComposer?: React.ReactNode;
	onFilterMember?: (member: string | undefined) => void;
	onClearFilter?: () => void;
	onMentionClick?: (target: string) => void;
	onSeqRefClick?: (seq: number) => void;
	onQuickPrompt?: (text: string) => void;
	onApprove?: (id: string, kind: 'tool' | 'task', taskId?: string) => void;
	onDeny?: (id: string, kind: 'tool' | 'task', taskId?: string) => void;
	className?: string;
}

const COLLAPSE_CHAR_THRESHOLD = 280;
const COLLAPSE_LINE_THRESHOLD = 5;

function isLongBoardMessage(text: string): boolean {
	if (text.length > COLLAPSE_CHAR_THRESHOLD) {
		return true;
	}
	let newlines = 0;
	for (let i = 0; i < text.length; i += 1) {
		if (text.charCodeAt(i) === 10) {
			newlines += 1;
			if (newlines >= COLLAPSE_LINE_THRESHOLD) {
				return true;
			}
		}
	}
	return false;
}

function formatBoardTime(timestamp: number): string {
	return new Date(timestamp).toLocaleTimeString('zh-CN', {
		hour: '2-digit',
		minute: '2-digit',
	});
}

function formatAuthorLabel(author: string): string {
	if (author === 'coordinator') {
		return 'Coordinator';
	}
	if (author === 'user' || author === 'system') {
		return author;
	}
	return `@${author}`;
}

export function BoardView({
	channel,
	messages,
	members,
	filterMember,
	onFilterMember,
	onClearFilter,
	onMentionClick,
	onSeqRefClick,
	onApprove,
	onDeny,
	className,
}: BoardViewProps) {
	const [searchQuery, setSearchQuery] = React.useState('');
	const [highlightedSeq, setHighlightedSeq] = React.useState<number | null>(null);
	const [showLatestBtn, setShowLatestBtn] = React.useState(false);
	const [expandedKeys, setExpandedKeys] = React.useState<ReadonlySet<string>>(() => new Set());
	const [filterOpen, setFilterOpen] = React.useState(false);
	const feedRef = React.useRef<HTMLDivElement | null>(null);
	const itemRefs = React.useRef(new Map<number, HTMLElement>());

	const memberByName = React.useMemo(() => {
		const map = new Map<string, SwarmMemberItem>();
		for (const member of members ?? []) {
			map.set(member.name, member);
		}
		return map;
	}, [members]);

	const toggleExpanded = React.useCallback((key: string) => {
		setExpandedKeys((prev) => {
			const next = new Set(prev);
			if (next.has(key)) {
				next.delete(key);
			} else {
				next.add(key);
			}
			return next;
		});
	}, []);

	const visibleMessages = React.useMemo(() => {
		const q = searchQuery.trim().toLowerCase();
		return messages.filter((msg) => {
			if (msg.id.startsWith('stream_')) {
				return false;
			}
			if (channel && msg.channelId && msg.channelId !== channel.channelId) {
				return false;
			}
			if (
				filterMember &&
				msg.author !== filterMember &&
				!msg.mentions.includes(filterMember) &&
				!msg.mentions.includes('all')
			) {
				return false;
			}
			if (
				q &&
				!msg.text.toLowerCase().includes(q) &&
				!msg.author.toLowerCase().includes(q) &&
				!String(msg.seq).includes(q)
			) {
				return false;
			}
			return true;
		});
	}, [messages, channel, filterMember, searchQuery]);

	const jumpToSeq = React.useCallback(
		(seq: number) => {
			const el = itemRefs.current.get(seq);
			const container = feedRef.current;
			if (el && container) {
				const targetTop = el.offsetTop - container.clientHeight / 3;
				container.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
				setHighlightedSeq(seq);
				setTimeout(() => {
					setHighlightedSeq((current) => (current === seq ? null : current));
				}, 1800);
			}
			onSeqRefClick?.(seq);
		},
		[onSeqRefClick],
	);

	const scrollToLatest = () => {
		const container = feedRef.current;
		if (container) {
			container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
		}
	};

	const handleScroll = () => {
		const container = feedRef.current;
		if (!container) {
			return;
		}
		const distanceFromBottom =
			container.scrollHeight - container.scrollTop - container.clientHeight;
		setShowLatestBtn(distanceFromBottom > 120);
	};

	const canPickMemberFilter = Boolean(onFilterMember && members && members.length > 0);

	return (
		<section className={clsx(styles.boardRoot, className)} aria-label="蜂巢消息板">
			<div className={styles.boardSearchBar}>
				<div className={styles.boardSearchPill}>
					<Search size={13} className={styles.boardSearchIcon} aria-hidden="true" />
					<input
						type="text"
						className={styles.boardSearchNativeInput}
						placeholder="Search"
						aria-label="搜索消息板"
						value={searchQuery}
						onChange={(e) => setSearchQuery(e.target.value)}
					/>
					{searchQuery ? (
						<button
							type="button"
							className={styles.boardSearchClearBtn}
							aria-label="清空搜索"
							onClick={() => setSearchQuery('')}
						>
							<X size={11} />
						</button>
					) : null}
				</div>

				{filterMember && onClearFilter ? (
					<Tooltip content={`清除 @${filterMember} 过滤`}>
						<button type="button" className={styles.activeFilterPill} onClick={onClearFilter}>
							<AgentAvatar
								name={filterMember}
								role={memberByName.get(filterMember)?.role}
								size={15}
								shape="circle"
							/>
							<span>@{filterMember}</span>
							<X size={11} />
						</button>
					</Tooltip>
				) : canPickMemberFilter ? (
					<Popover.Root open={filterOpen} onOpenChange={setFilterOpen}>
						<Popover.Trigger>
							<IconButton
								size="1"
								variant="ghost"
								color="gray"
								aria-label="按成员筛选"
								style={{ cursor: 'pointer' }}
							>
								<Filter size={13} />
							</IconButton>
						</Popover.Trigger>
						<Popover.Content size="1" align="end" style={{ width: 204, padding: 6 }}>
							<div className={styles.filterPopoverList}>
								{(members ?? []).map((member) => (
									<button
										key={member.name}
										type="button"
										className={styles.filterPopoverItem}
										onClick={() => {
											onFilterMember?.(member.name);
											setFilterOpen(false);
										}}
									>
										<AgentAvatar
											name={member.name}
											role={member.role}
											backend={member.backend}
											size={20}
										/>
										<span className={styles.filterPopoverName}>
											{formatAuthorLabel(member.name)}
										</span>
										<EngineBrandIcon backend={member.backend} size={11} />
									</button>
								))}
							</div>
						</Popover.Content>
					</Popover.Root>
				) : (
					<IconButton size="1" variant="ghost" color="gray" aria-label="筛选">
						<Filter size={13} />
					</IconButton>
				)}
			</div>

			<div
				ref={feedRef}
				className={styles.boardFeed}
				role="log"
				aria-live="polite"
				onScroll={handleScroll}
			>
				{visibleMessages.length === 0 ? (
					<EmptyState
						title={searchQuery ? '无匹配记录' : '消息板为空'}
						description={
							searchQuery
								? '尝试换个关键词或清空搜索条件。'
								: '成员之间的指派、汇报与验收会按顺序记录在这里。'
						}
					/>
				) : (
					visibleMessages.map((msg) => {
						const msgKey = msg.id || String(msg.seq);
						const segments = parseMessageTokens(msg.text);
						const firstTarget = msg.mentions[0];
						const authorMember = memberByName.get(msg.author);
						const isLong = isLongBoardMessage(msg.text);
						const isExpanded = expandedKeys.has(msgKey);
						const isCollapsed = isLong && !isExpanded;

						const bodyContent = (
							<div className={styles.boardBody}>
								{segments.map((seg, index) => {
									if (seg.kind === 'mention') {
										return (
											<button
												key={index}
												type="button"
												className={styles.mentionChip}
												onClick={() => onMentionClick?.(seg.target)}
											>
												{seg.raw}
											</button>
										);
									}
									if (seg.kind === 'seqRef') {
										return (
											<button
												key={index}
												type="button"
												className={styles.seqRefChip}
												onClick={() => jumpToSeq(seg.seq)}
											>
												{seg.raw}
											</button>
										);
									}
									return <React.Fragment key={index}>{seg.value}</React.Fragment>;
								})}
							</div>
						);

						return (
							<article
								key={msgKey}
								ref={(node) => {
									if (node) {
										itemRefs.current.set(msg.seq, node);
									} else {
										itemRefs.current.delete(msg.seq);
									}
								}}
								className={clsx(
									styles.boardRow,
									highlightedSeq === msg.seq && styles.boardRowHighlighted,
								)}
							>
								<AgentAvatar
									name={msg.author}
									role={authorMember?.role}
									backend={authorMember?.backend}
									size={28}
									className={styles.boardAvatarSlot}
								/>

								<div className={styles.boardRowContent}>
									<header className={styles.boardRowHeader}>
										<div className={styles.boardAuthorLine}>
											<button
												type="button"
												className={styles.boardAuthorBtn}
												onClick={() => onMentionClick?.(msg.author)}
											>
												{formatAuthorLabel(msg.author)}
											</button>
											{authorMember ? (
												<EngineBrandIcon
													backend={authorMember.backend}
													size={11}
													className={styles.boardAuthorEngine}
												/>
											) : null}
											{firstTarget ? (
												<span className={styles.boardTarget}>
													<ArrowRight size={11} />@{firstTarget}
												</span>
											) : null}
										</div>
										<button
											type="button"
											className={styles.boardSeqMeta}
											onClick={() => jumpToSeq(msg.seq)}
										>
											#{msg.seq} · {formatBoardTime(msg.timestamp)}
										</button>
									</header>

									{isCollapsed ? (
										<div
											className={styles.boardBodyCollapsed}
											onClick={(event) => {
												if ((event.target as HTMLElement).closest('button')) {
													return;
												}
												toggleExpanded(msgKey);
											}}
										>
											{bodyContent}
											<div className={styles.boardFadeMask}>
												<button
													type="button"
													className={styles.boardExpandBtn}
													onClick={() => toggleExpanded(msgKey)}
												>
													<span>展开</span>
													<ChevronDown size={11} />
												</button>
											</div>
										</div>
									) : (
										<>
											{bodyContent}
											{isLong ? (
												<div className={styles.boardCollapseRow}>
													<button
														type="button"
														className={styles.boardCollapseBtn}
														onClick={() => toggleExpanded(msgKey)}
													>
														<span>收起</span>
														<ChevronUp size={11} />
													</button>
												</div>
											) : null}
										</>
									)}

									{msg.toolExecution ? (
										<div className={styles.boardToolWrap}>
											<ToolResultCard
												execution={msg.toolExecution}
												approval={msg.approval}
												onApprove={(id) =>
													onApprove?.(id, msg.approval?.kind ?? 'tool', msg.approval?.taskId)
												}
												onDeny={(id) =>
													onDeny?.(id, msg.approval?.kind ?? 'tool', msg.approval?.taskId)
												}
											/>
										</div>
									) : null}
								</div>
							</article>
						);
					})
				)}
			</div>

			{showLatestBtn || visibleMessages.length > 6 ? (
				<button type="button" className={styles.latestPill} onClick={scrollToLatest}>
					<ArrowDown size={12} />
					<Text size="1" weight="medium">
						Latest
					</Text>
				</button>
			) : null}
		</section>
	);
}
