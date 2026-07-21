import React from 'react';
import clsx from 'clsx';
import TextareaAutosize from 'react-textarea-autosize';

import type { SelectOption, ShortcutAction } from '../config';
import { Button } from '../../components/Button';
import styles from '../style.module.css';
import { CommandIcon, ContextIcon, FileIcon, ImageIcon, SendIcon } from './icons';
import { SelectField } from '../../components/SelectField';
import { CreateMsgQueue } from '../../../shared/msgQueue';

type ComposerPanelProps = {
	modeOptions: SelectOption[];
	modelOptions: SelectOption[];
	shortcutActions: ShortcutAction[];
	// 由扩展侧状态回填当前生效模型，避免首页和设置页的选择不同步。
	initialModel?: string;
	// 生成中时禁用输入，并把发送按钮切成停止按钮。
	isStreaming: boolean;
	onSend: (message: string, model: string) => void;
	onStop: () => void;
};

const shortcutIconMap = {
	context: ContextIcon,
	file: FileIcon,
	image: ImageIcon,
	command: CommandIcon,
} as const;

export function ComposerPanel({
	modeOptions,
	modelOptions,
	shortcutActions,
	initialModel,
	isStreaming,
	onSend,
	onStop: _onStop,
}: ComposerPanelProps) {
	const [mode, setMode] = React.useState(modeOptions[0]?.value ?? 'agent');
	const [model, setModel] = React.useState(initialModel ?? modelOptions[0]?.value ?? '');
	const [input, setInput] = React.useState('');
	const [queuedMessages, setQueuedMessages] = React.useState(() => CreateMsgQueue.toArray());
	const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
	const shouldRestoreFocusRef = React.useRef(false);

	React.useEffect(() => {
		// 设置页切换 provider / model 后，首页底部模型下拉需要自动回退到有效选项。
		setModel((current) => {
			if (modelOptions.some((option) => option.value === current)) {
				return current;
			}
			if (initialModel && modelOptions.some((option) => option.value === initialModel)) {
				return initialModel;
			}
			return modelOptions[0]?.value ?? '';
		});
	}, [initialModel, modelOptions]);

	const canSend = Boolean(input.trim()) && Boolean(model);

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
		onSend(nextQueuedMessage.message, nextQueuedMessage.model);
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
		if (!nextMessage || !model) {
			return;
		}

		// 如果当前还在生成，就先把新消息排队，等上一轮结束后自动发送。
		if (isStreaming) {
			msgQueue.current.enqueue({
				message: nextMessage,
				model,
			});
			setQueuedMessages(msgQueue.current.toArray());
			setInput('');
			return;
		}

		onSend(nextMessage, model);
		setInput('');
	}, [input, isStreaming, model, onSend]);

	return (
		<section className={styles.composerSection} aria-label="对话输入区">
			<div className={styles.composerShell}>
				<div className={styles.composerToolbar}>
					<SelectField
						label="模式"
						size="compact"
						value={mode}
						options={modeOptions}
						onChange={(nextValue) => {
							setMode(nextValue);
						}}
					/>
					<SelectField
						label="模型"
						size="wide"
						value={model}
						options={modelOptions}
						onChange={(nextValue) => {
							setModel(nextValue);
						}}
					/>
				</div>
				<div className={styles.composerBody}>
					{queuedMessages.length > 0 ? (
						<div className={styles.queuePanel} aria-label="待发送消息队列">
							<div className={styles.queueHeader}>
								<span className={styles.queueBadge}>排队中</span>
							</div>
							<div className={styles.queueList}>
								{queuedMessages.slice(0, 1).map((item, index) => (
									<div
										key={`${item.model}-${item.message}-${index}`}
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
						minRows={4}
						maxRows={10}
						value={input}
						onChange={(event) => {
							setInput(event.target.value);
						}}
						onFocus={() => {
							shouldRestoreFocusRef.current = true;
						}}
						onBlur={() => {
							shouldRestoreFocusRef.current = false;
						}}
						onKeyDown={(event) => {
							// 提供一个快捷发送入口，保持 textarea 仍然支持多行输入。
							if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
								event.preventDefault();
								handleSend();
							}
						}}
						className={styles.composerTextarea}
						placeholder="在此输入你的任务..."
					/>
					<div className={styles.composerFooter}>
						<div className={styles.shortcutRow}>
							{shortcutActions.map((action) => {
								const Icon = shortcutIconMap[action.id as keyof typeof shortcutIconMap];

								return (
									<Button
										key={action.id}
										className={styles.shortcutIconButton}
										title={action.label}
										aria-label={action.label}
									>
										<Icon className={styles.shortcutIcon} />
									</Button>
								);
							})}
						</div>
						<Button
							className={clsx(styles.sendButton, !canSend && styles.sendButtonDisabled)}
							disabled={!canSend}
							onClick={() => {
								// 空闲时直接发送；生成中时把消息加入队列，等当前回复结束后继续发送。
								handleSend();
							}}
							aria-label={isStreaming ? '加入队列' : '发送消息'}
							title={isStreaming ? '加入队列' : '发送消息'}
						>
							<SendIcon className={styles.sendIcon} />
						</Button>
					</div>
				</div>
			</div>
		</section>
	);
}
