import React from 'react';
import clsx from 'clsx';
import TextareaAutosize from 'react-textarea-autosize';

import {
	agentModelOptions,
	DEFAULT_AGENT_ROUTING,
	type AgentDefaults,
	type AgentModelCatalogs,
	type ChatAssistant,
	type ChatParticipant,
	type DiscussionRounds,
} from '../../../shared/agent-routing.js';
import {
	EXECUTION_PERMISSION_OPTIONS,
	resolveExecutionPermissionMode,
	type ExecutionPermissionMode,
} from '../../../shared/execution-permissions.js';
import { Button } from '../../components/Button';
import styles from '../style.module.css';
import { ContextPreview } from './context-preview';
import { ContextIcon, LogoMark, SendIcon, ShieldIcon, SummaryIcon } from './icons';
import type { SidebarContextMessage } from '../../../shared/webview';
import { CreateMsgQueue } from '../../../shared/msgQueue';

type ComposerPanelProps = {
	configuredAssistantLabel?: string;
	agentModels: AgentModelCatalogs;
	defaults?: AgentDefaults;
	defaultPermissionMode?: ExecutionPermissionMode;
	hasMessages: boolean;
	draft?: { text: string; append?: boolean };
	onDraftApplied: () => void;
	context: SidebarContextMessage | null;
	onAddContext: () => void;
	onClearContext: () => void;
	contextCount: number;
	onManageContexts: () => void;
	// 生成中时禁用输入，并把发送按钮切成停止按钮。
	isStreaming: boolean;
	onSend: (
		message: string,
		participants: ChatParticipant[],
		permissionMode?: ExecutionPermissionMode,
		leadAgent?: ChatAssistant,
		discussionRounds?: DiscussionRounds,
	) => void;
	onStop: () => void;
	onConclude?: () => void;
};

function RouteChoices({
	label,
	options,
	value,
	onChange,
}: {
	label: string;
	options: { value: string; label: string }[];
	value?: string;
	onChange: (value: string) => void;
}) {
	return (
		<div role="group" aria-label={label} className={styles.routeChoices}>
			<span>{label}</span>
			{options.map((option) => (
				<Button
					key={option.value}
					aria-pressed={option.value === value}
					className={styles.routeOption}
					onClick={() => onChange(option.value)}
				>
					{option.label}
				</Button>
			))}
		</div>
	);
}

export function ComposerPanel({
	configuredAssistantLabel,
	agentModels,
	defaults = DEFAULT_AGENT_ROUTING,
	defaultPermissionMode,
	hasMessages,
	draft,
	onDraftApplied,
	context,
	onAddContext,
	onClearContext,
	contextCount,
	onManageContexts,
	isStreaming,
	onSend,
	onStop,
	onConclude,
}: ComposerPanelProps) {
	const [pickerPage, setPickerPage] = React.useState<'members' | 'collaboration' | ChatAssistant>(
		'members',
	);
	const [routePanel, setRoutePanel] = React.useState<'participants' | 'permission'>();
	const [permissionChoice, setPermissionChoice] = React.useState<ExecutionPermissionMode>();
	const permissionMode = permissionChoice ?? resolveExecutionPermissionMode(defaultPermissionMode);
	const permissionLabel = EXECUTION_PERMISSION_OPTIONS.find(
		({ value }) => value === permissionMode,
	)?.label;
	const closePanel = () => {
		setRoutePanel(undefined);
		routeTrigger.current?.focus();
	};
	const togglePanel = (
		next: NonNullable<typeof routePanel>,
		event: React.MouseEvent<HTMLButtonElement>,
	) => {
		routeTrigger.current = event.currentTarget;
		setPickerPage('members');
		setRoutePanel((current) => (current === next ? undefined : next));
	};
	const routeRegion = React.useRef<HTMLDivElement>(null);
	const routeTrigger = React.useRef<HTMLButtonElement | null>(null);
	const routePanelId = React.useId();

	React.useEffect(() => {
		if (!routePanel) return;
		const closeOutside = (event: PointerEvent) => {
			if (!routeRegion.current?.contains(event.target as Node)) setRoutePanel(undefined);
		};
		const escape = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				setRoutePanel(undefined);
				routeTrigger.current?.focus();
			}
		};
		window.addEventListener('pointerdown', closeOutside);
		window.addEventListener('keydown', escape);
		return () => {
			window.removeEventListener('pointerdown', closeOutside);
			window.removeEventListener('keydown', escape);
		};
	}, [routePanel]);

	const [discussionRounds, setDiscussionRounds] = React.useState<DiscussionRounds>(3);
	const [leadChoice, setLeadChoice] = React.useState<ChatAssistant>();
	const [selectedAgents, setSelectedAgents] = React.useState<ChatAssistant[]>();
	const [models, setModels] = React.useState<Partial<Record<ChatAssistant, string>>>({});
	const participantOptions: Array<{ value: ChatAssistant; label: string }> = [
		{ value: 'gemini', label: 'Gemini' },
		{ value: 'codex', label: 'Codex' },
		{ value: 'traex', label: 'TraeX' },
		{ value: 'pi', label: 'Pi' },
		...(configuredAssistantLabel
			? [{ value: 'configured' as const, label: configuredAssistantLabel }]
			: []),
	];
	const [input, setInput] = React.useState('');
	const [summaryDraft, setSummaryDraft] = React.useState(false);
	const [queuedMessages, setQueuedMessages] = React.useState(() => CreateMsgQueue.toArray());
	const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
	const appliedDraft = React.useRef<typeof draft>(undefined);
	const shouldRestoreFocusRef = React.useRef(false);

	React.useEffect(() => {
		if (draft && appliedDraft.current !== draft) {
			appliedDraft.current = draft;
			setSummaryDraft(false);
			setInput((current) =>
				draft.append && current.trim() ? `${current}\n\n${draft.text}` : draft.text,
			);
			textareaRef.current?.focus();
			onDraftApplied();
		}
	}, [draft, onDraftApplied]);

	const agents = (selectedAgents ?? [defaults.assistant]).filter((agent) =>
		participantOptions.some(({ value }) => value === agent),
	);
	if (!agents.length) agents.push('gemini');
	const participants = agents.map((agent) => ({
		agent,
		model: models[agent] ?? defaults.models[agent] ?? '',
	}));
	const participantLabel = ({ agent, model }: ChatParticipant) =>
		agentModelOptions(agentModels, agent, model).find((option) => option.value === model && model)
			?.label ?? participantOptions.find(({ value }) => value === agent)?.label;
	const firstLabel = participantLabel(participants[0]);
	const leadAgent =
		participants.length > 1 && leadChoice && agents.includes(leadChoice) ? leadChoice : undefined;
	const leadLabel = participantOptions.find(({ value }) => value === leadAgent)?.label;
	const participantsLabel = leadLabel
		? `主 Agent · ${leadLabel}`
		: participants.length > 1
			? `${participants.length} 个 AI`
			: firstLabel;
	const toggleAgent = (agent: ChatAssistant) => {
		if (agents.includes(agent)) {
			if (agents.length > 1) {
				setSelectedAgents(agents.filter((value) => value !== agent));
				if (agent === leadChoice || agents.length === 2) setLeadChoice(undefined);
			}
		} else {
			setSelectedAgents([...agents, agent]);
		}
	};
	const canSend = Boolean(input.trim());

	// 消息队列
	const msgQueue = React.useRef(CreateMsgQueue);

	React.useEffect(() => {
		// 当前一轮流式回复结束后，自动取出下一条排队消息继续发送。
		if (isStreaming || msgQueue.current.isEmpty()) {
			return;
		}

		const nextQueuedMessage = msgQueue.current.dequeue();
		if (!nextQueuedMessage) {
			return;
		}

		setQueuedMessages(msgQueue.current.toArray());
		onSend(
			nextQueuedMessage.message,
			nextQueuedMessage.participants,
			nextQueuedMessage.permissionMode,
			nextQueuedMessage.leadAgent,
			nextQueuedMessage.discussionRounds,
		);
	}, [isStreaming, onSend]);

	React.useLayoutEffect(() => {
		// 流式过程中首页会持续收到新 state 并触发重渲染。
		// 如果用户此时正在输入，主动把焦点恢复到 textarea，避免“点进去又立刻失焦”。
		if (!shouldRestoreFocusRef.current || document.activeElement === textareaRef.current) {
			return;
		}

		textareaRef.current?.focus({ preventScroll: true });
	});

	const handleSend = React.useCallback(() => {
		// ComposerPanel 只负责采集输入并把“发送意图”抛给上层，
		// 真正的 LLM 调用和流式状态维护都在扩展侧完成。
		const nextMessage = input.trim();
		if (!nextMessage) {
			return;
		}

		const recipients = summaryDraft
			? [participants.find(({ agent }) => agent === leadAgent) ?? participants[0]]
			: participants;
		const coordinator = summaryDraft ? undefined : leadAgent;
		setSummaryDraft(false);

		// 如果当前还在生成，就先把新消息排队，等上一轮结束后自动发送。
		if (isStreaming) {
			msgQueue.current.enqueue({
				message: nextMessage,
				participants: recipients,
				permissionMode,
				leadAgent: coordinator,
				discussionRounds,
			});
			setQueuedMessages(msgQueue.current.toArray());
			setInput('');
			return;
		}

		onSend(nextMessage, recipients, permissionMode, coordinator, discussionRounds);
		setInput('');
	}, [
		input,
		isStreaming,
		participants,
		permissionMode,
		leadAgent,
		discussionRounds,
		summaryDraft,
		onSend,
	]);

	return (
		<section className={styles.composerSection} aria-label="对话输入区">
			<div className={styles.composerShell}>
				{context && <ContextPreview message={context} onRemove={onClearContext} />}
				{contextCount > 1 && (
					<Button className={styles.contextCountButton} onClick={onManageContexts}>
						管理 {contextCount} 项上下文
					</Button>
				)}
				<div className={styles.composerBody}>
					{queuedMessages.length > 0 ? (
						<div className={styles.queuePanel} aria-label="待发送消息队列">
							<div className={styles.queueHeader}>
								<span className={styles.queueBadge}>排队中</span>
							</div>
							<div className={styles.queueList}>
								{queuedMessages.slice(0, 1).map((item, index) => (
									<div
										key={`${item.message}-${index}`}
										className={styles.queueItem}
										title={item.message}
									>
										<span className={styles.queueIndex}>{index + 1}</span>
										<span className={styles.queueMessage}>{item.message}</span>
									</div>
								))}
								{queuedMessages.length > 1 ? (
									<span className={styles.queueMore}>+{queuedMessages.length - 1} 条</span>
								) : null}
							</div>
						</div>
					) : null}
					<TextareaAutosize
						ref={textareaRef}
						minRows={2}
						maxRows={6}
						value={input}
						onChange={(event) => {
							setInput(event.target.value);
							if (!event.target.value.trim()) setSummaryDraft(false);
						}}
						onFocus={() => {
							shouldRestoreFocusRef.current = true;
						}}
						onBlur={() => {
							shouldRestoreFocusRef.current = false;
						}}
						onKeyDown={(event) => {
							// 提供一个快捷发送入口，保持 textarea 仍然支持多行输入。
							if (
								!event.nativeEvent.isComposing &&
								(event.metaKey || event.ctrlKey) &&
								event.key === 'Enter'
							) {
								event.preventDefault();
								handleSend();
							}
						}}
						className={styles.composerTextarea}
						aria-label="对话消息"
						placeholder="讨论代码，或说明要执行的任务…"
					/>
					<div className={styles.composerFooter}>
						<div className={styles.routeTools} ref={routeRegion}>
							<Button
								className={clsx(styles.routeTool, styles.routeModel)}
								aria-label="选择参与者"
								aria-expanded={routePanel === 'participants'}
								aria-controls={routePanel === 'participants' ? routePanelId : undefined}
								title={[
									leadLabel && `主 Agent · ${leadLabel}`,
									...participants.map(participantLabel),
								]
									.filter(Boolean)
									.join(' · ')}
								onClick={(event) => togglePanel('participants', event)}
							>
								<LogoMark className={styles.shortcutIcon} />
								<span>{participantsLabel}</span>
							</Button>
							{(participants.length === 1 || leadAgent) && (
								<Button
									className={styles.routeTool}
									aria-label={`权限 · ${permissionLabel}`}
									aria-expanded={routePanel === 'permission'}
									aria-controls={routePanel === 'permission' ? routePanelId : undefined}
									title={`权限 · ${permissionLabel}`}
									data-full-access={permissionMode === 'full-access'}
									onClick={(event) => togglePanel('permission', event)}
								>
									<ShieldIcon className={styles.shortcutIcon} />
								</Button>
							)}
							{routePanel && (
								<div className={styles.routePopover} id={routePanelId}>
									{routePanel === 'participants' && (
										<div className={styles.participantPicker}>
											<header className={styles.pickerHeader}>
												{pickerPage !== 'members' && (
													<Button
														className={styles.pickerNav}
														onClick={() => setPickerPage('members')}
													>
														‹ 返回
													</Button>
												)}
												<strong>
													{pickerPage === 'members'
														? '参与者'
														: pickerPage === 'collaboration'
															? '协作设置'
															: `${participantOptions.find(({ value }) => value === pickerPage)?.label} 的模型`}
												</strong>
												{pickerPage === 'members' && <span>已选 {participants.length} 个</span>}
											</header>
											{pickerPage === 'members' ? (
												<>
													<div className={styles.pickerRows}>
														{participantOptions.map(({ value, label }) => {
															const selected = agents.includes(value);
															const model = models[value] ?? defaults.models[value] ?? '';
															const modelName = agentModelOptions(agentModels, value, model).find(
																(option) => option.value === model,
															)?.label;
															return (
																<div key={value} className={styles.participantRow}>
																	<Button
																		className={styles.participantToggle}
																		aria-pressed={selected}
																		onClick={() => toggleAgent(value)}
																	>
																		<span aria-hidden="true">{selected ? '✓' : ''}</span>
																		{label}
																	</Button>
																	<Button
																		className={styles.participantModel}
																		aria-label={`选择 ${label} 模型`}
																		onClick={() => setPickerPage(value)}
																	>
																		<span>{modelName}</span>
																		<span aria-hidden="true">›</span>
																	</Button>
																</div>
															);
														})}
													</div>
													{participants.length > 1 && (
														<Button
															className={styles.pickerFooter}
															onClick={() => setPickerPage('collaboration')}
														>
															<span>协作设置</span>
															<span>
																{leadLabel ? `${leadLabel} 主持` : '平等讨论'} ·{' '}
																{discussionRounds === 'continuous'
																	? '持续'
																	: `${discussionRounds} 轮`}{' '}
																<span aria-hidden="true">›</span>
															</span>
														</Button>
													)}
												</>
											) : pickerPage === 'collaboration' ? (
												<div className={styles.peerMode}>
													<RouteChoices
														label="协作方式"
														options={[
															{ value: '', label: '平等讨论' },
															...participantOptions
																.filter(({ value }) => agents.includes(value))
																.map(({ value, label }) => ({ value, label: `${label} 主持` })),
														]}
														value={leadAgent ?? ''}
														onChange={(value) =>
															setLeadChoice(value ? (value as ChatAssistant) : undefined)
														}
													/>
													<RouteChoices
														label="讨论轮数"
														options={[
															{ value: '2', label: '2 轮' },
															{ value: '3', label: '3 轮' },
															{ value: '5', label: '5 轮' },
															{ value: 'continuous', label: '持续讨论' },
														]}
														value={String(discussionRounds)}
														onChange={(value) =>
															setDiscussionRounds(
																value === 'continuous'
																	? value
																	: (Number(value) as DiscussionRounds),
															)
														}
													/>
												</div>
											) : (
												<div className={styles.pickerRows}>
													{agentModelOptions(
														agentModels,
														pickerPage,
														models[pickerPage] ?? defaults.models[pickerPage],
													).map((option) => (
														<Button
															key={option.value}
															className={styles.modelChoice}
															aria-pressed={
																option.value ===
																(models[pickerPage] ?? defaults.models[pickerPage] ?? '')
															}
															onClick={() => {
																setModels((current) => ({
																	...current,
																	[pickerPage]: option.value,
																}));
																if (!agents.includes(pickerPage))
																	setSelectedAgents([...agents, pickerPage]);
																setPickerPage('members');
															}}
														>
															{option.label}
														</Button>
													))}
												</div>
											)}
										</div>
									)}
									{routePanel === 'permission' && (
										<RouteChoices
											label={leadAgent ? '派工权限' : '本次对话权限'}
											options={[...EXECUTION_PERMISSION_OPTIONS]}
											value={permissionMode}
											onChange={(value) => {
												setPermissionChoice(value as ExecutionPermissionMode);
												closePanel();
											}}
										/>
									)}
								</div>
							)}
						</div>
						<Button
							className={styles.contextAddButton}
							onClick={onAddContext}
							title="添加编辑器选区或当前文件"
							aria-label="添加上下文"
						>
							<ContextIcon className={styles.shortcutIcon} />
						</Button>
						{hasMessages && (
							<Button
								className={styles.contextAddButton}
								disabled={canSend}
								aria-label="总结对话"
								title={canSend ? '发送当前草稿后可总结对话' : '总结对话'}
								onClick={() => {
									setSummaryDraft(true);
									setInput(
										'只根据已有讨论写一份简短纪要：结论、仍有分歧的地方、实际完成的工作和可选下一步。',
									);
									textareaRef.current?.focus();
								}}
							>
								<SummaryIcon className={styles.shortcutIcon} />
							</Button>
						)}
						{onConclude && (
							<Button
								className={styles.contextAddButton}
								onClick={onConclude}
								title="讨论完当前轮后收束"
							>
								收束
							</Button>
						)}
						{isStreaming && (
							<Button
								className={styles.contextAddButton}
								onClick={onStop}
								aria-label="停止回复"
								title="停止回复"
							>
								■
							</Button>
						)}
						<Button
							className={clsx(styles.sendButton, !canSend && styles.sendButtonDisabled)}
							disabled={!canSend}
							onClick={() => {
								// 空闲时直接发送；生成中时把消息加入队列，等当前回复结束后继续发送。
								handleSend();
							}}
							aria-label={isStreaming ? '加入队列' : '发送消息'}
							title={isStreaming ? '加入队列（Ctrl / ⌘ + Enter）' : '发送消息（Ctrl / ⌘ + Enter）'}
						>
							<SendIcon className={styles.sendIcon} />
						</Button>
					</div>
				</div>
			</div>
		</section>
	);
}
