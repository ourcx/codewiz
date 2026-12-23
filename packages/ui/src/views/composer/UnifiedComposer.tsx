import React from 'react';
import clsx from 'clsx';
import { DropdownMenu, Flex, IconButton, Text, Tooltip } from '@radix-ui/themes';
import { ArrowRight, Check, ChevronDown, Plus, ShieldCheck, Square, X, Zap } from 'lucide-react';
import { EngineBrandIcon, FileTypeIcon } from '../../assets/index.js';
import type {
	AgentBackendId,
	ContextEntryItem,
	SwarmChannelItem,
	SwarmMemberItem,
	SwarmMessageItem,
} from '../../models/workbench.js';
import {
	applyComposerCompletion,
	computeComposerTrigger,
	type ComposerTrigger,
} from '../../utils/swarm-helpers.js';
import styles from './style.module.css';

export interface ComposerSubmitPayload {
	text: string;
	backend: AgentBackendId;
	permissionMode: 'full-access' | 'auto-review' | 'ask';
}

export interface UnifiedComposerProps {
	variant?: 'hero' | 'docked';
	members: readonly SwarmMemberItem[];
	channels: readonly SwarmChannelItem[];
	recentMessages: readonly SwarmMessageItem[];
	attachments?: readonly ContextEntryItem[];
	isStreaming?: boolean;
	canCaptureEditor?: boolean;
	canPickFiles?: boolean;
	draftInsert?: { id: string; text: string };
	onSend: (payload: ComposerSubmitPayload) => void;
	onStop?: () => void;
	onAddContext?: () => void;
	onRemoveAttachment?: (id: string) => void;
	className?: string;
}

interface Suggestion {
	key: string;
	replacement: string;
	label: string;
	meta?: string;
}

const SLASH_COMMANDS: ReadonlyArray<Suggestion> = [
	{
		key: 'swarm',
		replacement: '/swarm',
		label: '/swarm <任务目标>',
		meta: '启动蜂巢协作并拉起 Coder + Verifier 团队',
	},
	{
		key: 'add',
		replacement: '/add',
		label: '/add <成员> [引擎] <任务>',
		meta: '新增蜂巢成员并立即唤醒',
	},
	{
		key: 'skydive',
		replacement: '/skydive',
		label: '/skydive [start|agent|human|stop]',
		meta: '开启或切换 Skydive 实时控屏',
	},
	{
		key: 'browser',
		replacement: '/browser',
		label: '/browser <URL>',
		meta: '用内置 Browser Use 打开并解析网页',
	},
	{
		key: 'screen',
		replacement: '/screen',
		label: '/screen',
		meta: '用 Computer Use 截取当前桌面画面',
	},
	{
		key: 'model',
		replacement: '/model',
		label: '/model <pi|codex|traex|gemini> [模型]',
		meta: '切换 Coordinator 底层引擎与模型',
	},
	{
		key: 'status',
		replacement: '/status',
		label: '/status',
		meta: '查看蜂巢成员、引擎与工具状态',
	},
	{
		key: 'clear',
		replacement: '/clear',
		label: '/clear',
		meta: '清空当前对话与看板历史',
	},
	{
		key: 'help',
		replacement: '/help',
		label: '/help',
		meta: '列出所有可用指令',
	},
];

const BACKEND_OPTIONS: ReadonlyArray<{
	value: AgentBackendId;
	label: string;
	hint: string;
}> = [
	{ value: 'pi', label: 'Pi', hint: '默认调度内核' },
	{ value: 'codex', label: 'Codex', hint: '强编码与架构' },
	{ value: 'gemini', label: 'Gemini', hint: '长上下文分析' },
	{ value: 'traex', label: 'TraeX', hint: '异构协作' },
];

const PERMISSION_OPTIONS: ReadonlyArray<{
	value: 'full-access' | 'auto-review' | 'ask';
	label: string;
	hint: string;
}> = [
	{ value: 'full-access', label: '极速直通', hint: '无沙箱全权限执行' },
	{ value: 'auto-review', label: '自动审查', hint: '写入后自动交叉审查' },
	{ value: 'ask', label: '逐次审批', hint: '高危操作需手动确认' },
];

export function UnifiedComposer({
	members,
	channels,
	recentMessages,
	attachments = [],
	isStreaming = false,
	canCaptureEditor = false,
	canPickFiles = false,
	draftInsert,
	onSend,
	onStop,
	onAddContext,
	onRemoveAttachment,
	className,
}: UnifiedComposerProps) {
	const [text, setText] = React.useState('');
	const [cursorPos, setCursorPos] = React.useState(0);
	const [backend, setBackend] = React.useState<AgentBackendId>('pi');
	const [permissionMode, setPermissionMode] = React.useState<'full-access' | 'auto-review' | 'ask'>(
		'full-access',
	);
	const [activeSuggestionIdx, setActiveSuggestionIdx] = React.useState(0);
	const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
	const lastDraftIdRef = React.useRef<string | undefined>(undefined);

	React.useEffect(() => {
		if (draftInsert && draftInsert.id !== lastDraftIdRef.current) {
			lastDraftIdRef.current = draftInsert.id;
			setText((prev) => (prev.trim() ? `${prev} ${draftInsert.text}` : draftInsert.text));
			textareaRef.current?.focus();
		}
	}, [draftInsert]);

	React.useEffect(() => {
		const el = textareaRef.current;
		if (!el) {
			return;
		}
		el.style.height = 'auto';
		el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
	}, [text]);

	const trigger: ComposerTrigger | null = React.useMemo(
		() => computeComposerTrigger(text, cursorPos),
		[text, cursorPos],
	);

	const suggestions: Suggestion[] = React.useMemo(() => {
		if (!trigger) {
			return [];
		}
		const query = trigger.query.toLowerCase();
		if (trigger.kind === 'slash') {
			return SLASH_COMMANDS.filter(
				(cmd) =>
					cmd.key.includes(query) ||
					cmd.label.toLowerCase().includes(query) ||
					(cmd.meta?.toLowerCase().includes(query) ?? false),
			).slice(0, 9);
		}
		if (trigger.kind === 'mention') {
			const base: Suggestion[] = [
				{ key: 'all', replacement: '@all', label: '@all', meta: '唤醒全体成员' },
				...members.map((member) => ({
					key: member.name,
					replacement: `@${member.name}`,
					label: `@${member.name}`,
					meta: `${member.role} · ${member.backend}`,
				})),
			];
			return base.filter((item) => item.key.toLowerCase().includes(query)).slice(0, 8);
		}
		if (trigger.kind === 'seq') {
			return recentMessages
				.slice()
				.reverse()
				.filter((msg) => String(msg.seq).startsWith(query))
				.slice(0, 8)
				.map((msg) => ({
					key: `seq-${msg.seq}`,
					replacement: `#${msg.seq}`,
					label: `#${msg.seq}`,
					meta: `${msg.author}: ${msg.text.slice(0, 40)}`,
				}));
		}
		return channels
			.filter((ch) => ch.name.toLowerCase().includes(query))
			.slice(0, 8)
			.map((ch) => ({
				key: `ch-${ch.channelId}`,
				replacement: `#${ch.name}`,
				label: `#${ch.name}`,
				meta: ch.description,
			}));
	}, [trigger, members, channels, recentMessages]);

	React.useEffect(() => {
		setActiveSuggestionIdx(0);
	}, [trigger?.kind, trigger?.query]);

	const applySuggestion = (suggestion: Suggestion) => {
		if (!trigger) {
			return;
		}
		const { text: nextText, nextCursor } = applyComposerCompletion(
			text,
			trigger,
			suggestion.replacement,
		);
		setText(nextText);
		setCursorPos(nextCursor);
		requestAnimationFrame(() => {
			if (textareaRef.current) {
				textareaRef.current.focus();
				textareaRef.current.setSelectionRange(nextCursor, nextCursor);
			}
		});
	};

	const submit = () => {
		const trimmed = text.trim();
		if (!trimmed) {
			return;
		}
		onSend({ text: trimmed, backend, permissionMode });
		setText('');
		setCursorPos(0);
	};

	const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
		if (suggestions.length > 0 && trigger) {
			if (event.key === 'ArrowDown') {
				event.preventDefault();
				setActiveSuggestionIdx((i) => (i + 1) % suggestions.length);
				return;
			}
			if (event.key === 'ArrowUp') {
				event.preventDefault();
				setActiveSuggestionIdx((i) => (i - 1 + suggestions.length) % suggestions.length);
				return;
			}
			if (event.key === 'Tab' || (event.key === 'Enter' && !event.metaKey && !event.ctrlKey)) {
				event.preventDefault();
				applySuggestion(suggestions[activeSuggestionIdx] ?? suggestions[0]);
				return;
			}
			if (event.key === 'Escape') {
				event.preventDefault();
				setCursorPos(0);
				return;
			}
		}

		if (
			!event.nativeEvent.isComposing &&
			(event.metaKey || event.ctrlKey) &&
			event.key === 'Enter'
		) {
			event.preventDefault();
			submit();
		}
	};

	const canSubmit = Boolean(text.trim());

	return (
		<section className={clsx(styles.composer, className)} aria-label="统一指令输入区">
			<div className={styles.composerInner}>
				{suggestions.length > 0 && trigger ? (
					<div className={styles.autocomplete} role="listbox" aria-label="快捷补全">
						{suggestions.map((item, idx) => (
							<button
								key={item.key}
								type="button"
								role="option"
								aria-selected={idx === activeSuggestionIdx}
								className={clsx(
									styles.suggestionItem,
									idx === activeSuggestionIdx && styles.suggestionItemActive,
								)}
								onMouseDown={(event) => {
									event.preventDefault();
									applySuggestion(item);
								}}
							>
								<span className={styles.suggestionLabel}>{item.label}</span>
								{item.meta ? <span className={styles.suggestionMeta}>{item.meta}</span> : null}
							</button>
						))}
					</div>
				) : null}

				{/* Signature Antigravity icy-blue top-lit aura composer */}
				<div className={styles.inputAuraFrame}>
					<div className={styles.inputCard}>
						{attachments.length > 0 ? (
							<div className={styles.attachmentStrip} aria-label="已附加上下文">
								{attachments.map((item) => (
									<span key={item.id} className={styles.attachmentChip}>
										{item.kind === 'file' || item.kind === 'selection' ? (
											<FileTypeIcon filename={item.path ?? item.label} size={13} />
										) : null}
										<span className={styles.attachmentLabel}>{item.label}</span>
										{onRemoveAttachment ? (
											<button
												type="button"
												className={styles.removeChipBtn}
												aria-label={`移除 ${item.label}`}
												onClick={() => onRemoveAttachment(item.id)}
											>
												<X size={10} />
											</button>
										) : null}
									</span>
								))}
							</div>
						) : null}

						<textarea
							ref={textareaRef}
							rows={2}
							value={text}
							className={styles.textarea}
							placeholder="输入任务或 / 指令（/swarm、/skydive、/browser、@成员）…"
							aria-label="输入指令或消息"
							onChange={(event) => {
								setText(event.target.value);
								setCursorPos(event.target.selectionStart ?? event.target.value.length);
							}}
							onClick={(event) => setCursorPos(event.currentTarget.selectionStart ?? 0)}
							onKeyUp={(event) => setCursorPos(event.currentTarget.selectionStart ?? 0)}
							onKeyDown={handleKeyDown}
						/>

						<div className={styles.toolbar}>
							<Flex align="center" gap="1" wrap="wrap">
								{onAddContext && (canCaptureEditor || canPickFiles) ? (
									<Tooltip content={canCaptureEditor ? '附带编辑器选区' : '添加文件或上下文'}>
										<button
											type="button"
											aria-label="添加上下文"
											onClick={onAddContext}
											className={styles.iconTrigger}
										>
											<Plus size={15} strokeWidth={1.85} />
										</button>
									</Tooltip>
								) : null}

								<DropdownMenu.Root>
									<DropdownMenu.Trigger>
										<button
											type="button"
											className={styles.pillTrigger}
											data-selected-backend={backend}
											aria-label="选择执行引擎"
										>
											<EngineBrandIcon backend={backend} size={15} className={styles.engineIcon} />
											<span className={styles.pillLabel}>
												{BACKEND_OPTIONS.find((item) => item.value === backend)?.label ?? backend}
											</span>
											<ChevronDown size={13} strokeWidth={1.8} className={styles.chevronIcon} />
										</button>
									</DropdownMenu.Trigger>
									<DropdownMenu.Content size="1" side="top" align="start" sideOffset={6}>
										{BACKEND_OPTIONS.map((opt) => (
											<DropdownMenu.Item
												key={opt.value}
												onSelect={() => setBackend(opt.value)}
												style={{ cursor: 'pointer' }}
											>
												<Flex align="center" justify="between" gap="4" style={{ minWidth: 164 }}>
													<Flex align="center" gap="2">
														<EngineBrandIcon backend={opt.value} size={14} />
														<Text size="1" weight={backend === opt.value ? 'medium' : 'regular'}>
															{opt.label}
														</Text>
														<Text size="1" color="gray">
															{opt.hint}
														</Text>
													</Flex>
													{backend === opt.value ? <Check size={12} /> : null}
												</Flex>
											</DropdownMenu.Item>
										))}
									</DropdownMenu.Content>
								</DropdownMenu.Root>
							</Flex>

							<Flex align="center" gap="1">
								<DropdownMenu.Root>
									<DropdownMenu.Trigger>
										<button
											type="button"
											className={styles.pillTrigger}
											aria-label="选择执行权限模式"
										>
											{permissionMode === 'full-access' ? (
												<Zap size={13} strokeWidth={1.85} className={styles.mutedIcon} />
											) : (
												<ShieldCheck size={13} strokeWidth={1.85} className={styles.mutedIcon} />
											)}
											<span className={styles.pillLabel}>
												{PERMISSION_OPTIONS.find((item) => item.value === permissionMode)?.label ??
													permissionMode}
											</span>
											<ChevronDown size={13} strokeWidth={1.8} className={styles.chevronIcon} />
										</button>
									</DropdownMenu.Trigger>
									<DropdownMenu.Content size="1" side="top" align="end" sideOffset={6}>
										{PERMISSION_OPTIONS.map((opt) => (
											<DropdownMenu.Item
												key={opt.value}
												onSelect={() => setPermissionMode(opt.value)}
												style={{ cursor: 'pointer' }}
											>
												<Flex align="center" justify="between" gap="4" style={{ minWidth: 176 }}>
													<Flex direction="column">
														<Text
															size="1"
															weight={permissionMode === opt.value ? 'medium' : 'regular'}
														>
															{opt.label}
														</Text>
														<Text size="1" color="gray">
															{opt.hint}
														</Text>
													</Flex>
													{permissionMode === opt.value ? <Check size={12} /> : null}
												</Flex>
											</DropdownMenu.Item>
										))}
									</DropdownMenu.Content>
								</DropdownMenu.Root>
								{isStreaming && onStop ? (
									<Tooltip content="停止">
										<IconButton
											size="1"
											variant="soft"
											color="red"
											radius="full"
											aria-label="停止"
											onClick={onStop}
											style={{ cursor: 'pointer' }}
										>
											<Square size={11} fill="currentColor" />
										</IconButton>
									</Tooltip>
								) : null}
								<Tooltip content="发送 (⌘Enter)">
									<button
										type="button"
										aria-label="发送"
										disabled={!canSubmit}
										onClick={submit}
										className={clsx(styles.sendBtn, canSubmit && styles.sendBtnReady)}
									>
										<ArrowRight size={15} strokeWidth={2.25} />
									</button>
								</Tooltip>
							</Flex>
						</div>
					</div>
				</div>
			</div>
		</section>
	);
}
