import React from 'react';
import clsx from 'clsx';
import { IconButton, Tooltip } from '@radix-ui/themes';
import {
	ArrowRight,
	Check,
	ChevronRight,
	Copy,
	Layers,
	MonitorPlay,
	ShieldCheck,
} from 'lucide-react';
import { AgentAvatar, CodeWizLogoIcon, EngineBrandIcon } from '../../assets/index.js';
import type { AgentBackendId, SwarmChannelItem, SwarmMessageItem } from '../../models/workbench.js';
import { ToolResultCard } from '../tools/ToolResultCard.js';
import { MarkdownRenderer } from './MarkdownRenderer.js';
import styles from './chat-feed.module.css';

export interface ChatFeedProps {
	channel?: SwarmChannelItem;
	messages: readonly SwarmMessageItem[];
	onMentionClick?: (target: string) => void;
	onSeqClick?: (seq: number) => void;
	onFileClick?: (path: string) => void;
	onQuickPrompt?: (text: string) => void;
	onOpenSwarm?: () => void;
	onApprove?: (id: string, kind: 'tool' | 'task', taskId?: string) => void;
	onDeny?: (id: string, kind: 'tool' | 'task', taskId?: string) => void;
}

const ENGINE_BADGES: ReadonlyArray<{ id: AgentBackendId; label: string }> = [
	{ id: 'pi', label: 'Pi' },
	{ id: 'codex', label: 'Codex' },
	{ id: 'gemini', label: 'Gemini' },
	{ id: 'traex', label: 'TraeX' },
];

const STARTER_PROMPTS = [
	{
		text: '分析当前仓库架构并拆解可并行的开发任务',
		icon: Layers,
	},
	{
		text: '启动只读 Verifier 审查当前分支改动并运行测试',
		icon: ShieldCheck,
	},
	{
		text: '用内置 Browser Use 打开本地页面并汇报状态',
		icon: MonitorPlay,
	},
] as const;

function formatRelativeTime(timestamp: number): string {
	const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
	if (diffSec < 60) {
		return 'just now';
	}
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) {
		return `${diffMin}m ago`;
	}
	return new Date(timestamp).toLocaleTimeString('zh-CN', {
		hour: '2-digit',
		minute: '2-digit',
	});
}

export function ChatFeed({
	channel,
	messages,
	onMentionClick,
	onSeqClick,
	onFileClick,
	onQuickPrompt,
	onOpenSwarm,
	onApprove,
	onDeny,
}: ChatFeedProps) {
	const scrollRef = React.useRef<HTMLDivElement | null>(null);
	const [copiedId, setCopiedId] = React.useState<string | null>(null);

	const visibleMessages = React.useMemo(() => {
		return messages.filter((msg) => {
			if (channel && msg.channelId && msg.channelId !== channel.channelId) {
				return false;
			}
			return true;
		});
	}, [messages, channel]);

	React.useEffect(() => {
		const el = scrollRef.current;
		if (el) {
			el.scrollTop = el.scrollHeight;
		}
	}, [visibleMessages.length, visibleMessages[visibleMessages.length - 1]?.text]);

	const handleCopy = async (id: string, text: string) => {
		try {
			await navigator.clipboard?.writeText(text);
			setCopiedId(id);
			setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
		} catch {
			// Ignore clipboard failures
		}
	};

	if (visibleMessages.length === 0) {
		return (
			<div ref={scrollRef} className={styles.chatScroll}>
				<div className={styles.chatEmpty}>
					<div className={styles.heroPedestal} aria-hidden="true">
						<CodeWizLogoIcon size={44} />
					</div>

					<div className={styles.heroCopy}>
						<h1 className={styles.chatHeroTitle}>今天想推进哪项工作？</h1>
						<p className={styles.chatHeroSubtitle}>
							直接下达目标，Coordinator 将自动调度本地多引擎蜂巢协作执行与验证。
						</p>
					</div>

					<div className={styles.engineBadgeRow} aria-label="可用本地引擎">
						{ENGINE_BADGES.map((engine) => (
							<span key={engine.id} className={styles.engineBadge} data-engine-badge={engine.id}>
								<EngineBrandIcon backend={engine.id} size={14} />
								<span>{engine.label}</span>
							</span>
						))}
					</div>

					{onQuickPrompt ? (
						<div className={styles.quickPrompts}>
							{STARTER_PROMPTS.map((item) => {
								const PromptIcon = item.icon;
								return (
									<button
										key={item.text}
										type="button"
										className={styles.quickPromptRow}
										onClick={() => onQuickPrompt(item.text)}
									>
										<span className={styles.quickPromptIcon} aria-hidden="true">
											<PromptIcon size={14} strokeWidth={1.8} />
										</span>
										<span className={styles.quickPromptText}>{item.text}</span>
										<ArrowRight size={14} strokeWidth={1.8} className={styles.quickPromptArrow} />
									</button>
								);
							})}
						</div>
					) : null}
				</div>
			</div>
		);
	}

	return (
		<div ref={scrollRef} className={styles.chatScroll} role="log" aria-live="polite">
			<div className={styles.chatStream}>
				{visibleMessages.map((msg) => {
					const key = msg.id || String(msg.seq);
					const isUser = msg.author === 'user';
					const isSystem = msg.kind === 'system' || msg.author === 'system';
					const isStreamingDraft = msg.id.startsWith('stream_');
					const isCoordinator = msg.author === 'coordinator';

					if (isSystem) {
						return (
							<div key={key} className={styles.chatSystemLine}>
								<span className={styles.systemDot} aria-hidden="true" />
								<span>{msg.text}</span>
								{onOpenSwarm ? (
									<button type="button" className={styles.inlineLink} onClick={onOpenSwarm}>
										<span>查看蜂巢</span>
										<ChevronRight size={12} />
									</button>
								) : null}
							</div>
						);
					}

					if (isUser) {
						return (
							<div key={key} className={styles.chatUserBlock}>
								<div className={styles.chatUserBubble}>{msg.text}</div>
							</div>
						);
					}

					return (
						<article key={key} className={styles.chatAssistantBlock}>
							<div className={styles.chatAssistantMeta}>
								<AgentAvatar
									name={msg.author}
									role={isCoordinator ? 'coordinator' : undefined}
									size={20}
									shape="rounded"
								/>
								<span className={styles.chatAssistantAuthor}>
									{isCoordinator ? 'Coordinator' : `@${msg.author}`}
								</span>
								{isStreamingDraft ? (
									<span className={styles.workingStatus}>
										<span className={styles.workingPulseDot} aria-hidden="true" />
										<span>处理中…</span>
									</span>
								) : null}
							</div>

							<div
								className={clsx(
									styles.chatAssistantBody,
									msg.kind === 'blocker' && styles.chatBlockerBody,
								)}
							>
								<MarkdownRenderer
									content={msg.text}
									onMentionClick={onMentionClick}
									onSeqClick={onSeqClick}
									onFileClick={onFileClick}
								/>
							</div>

							{msg.toolExecution ? (
								<div className={styles.chatAttachment}>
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

							{msg.diffPreview ? (
								<div className={styles.chatAttachment}>
									<ToolResultCard
										execution={{
											id: `diff-${msg.seq}`,
											toolName: 'workspace_diff',
											category: 'task',
											status: 'done',
											resultView: {
												type: 'diff',
												filePath: msg.diffPreview.filePath,
												diff: msg.diffPreview.diff,
											},
										}}
									/>
								</div>
							) : null}

							{!isStreamingDraft ? (
								<div className={styles.chatFooterActions}>
									<Tooltip content={copiedId === key ? '已复制' : '复制'}>
										<IconButton
											size="1"
											variant="ghost"
											color="gray"
											aria-label={copiedId === key ? '已复制' : '复制'}
											onClick={() => void handleCopy(key, msg.text)}
											style={{ cursor: 'pointer' }}
										>
											{copiedId === key ? <Check size={12} /> : <Copy size={12} />}
										</IconButton>
									</Tooltip>
									<span className={styles.footerTime}>{formatRelativeTime(msg.timestamp)}</span>
								</div>
							) : null}
						</article>
					);
				})}
			</div>
		</div>
	);
}
