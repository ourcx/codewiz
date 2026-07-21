import React from 'react';
import clsx from 'clsx';
import TextareaAutosize from 'react-textarea-autosize';

import type { SelectOption, ShortcutAction } from '../config';
import { Button } from '../../components/Button';
import styles from '../style.module.css';
import { CommandIcon, ContextIcon, FileIcon, ImageIcon, SendIcon } from './icons';
import { SelectField } from '../../components/SelectField';

type ComposerPanelProps = {
	modeOptions: SelectOption[];
	modelOptions: SelectOption[];
	shortcutActions: ShortcutAction[];
};

const shortcutIconMap = {
	context: ContextIcon,
	file: FileIcon,
	image: ImageIcon,
	command: CommandIcon,
} as const;

export function ComposerPanel({ modeOptions, modelOptions, shortcutActions }: ComposerPanelProps) {
	const [mode, setMode] = React.useState(modeOptions[0]?.value ?? 'agent');
	const [model, setModel] = React.useState(modelOptions[0]?.value ?? '');
	const [input, setInput] = React.useState('');

	React.useEffect(() => {
		// 设置页切换 provider / model 后，首页底部模型下拉需要自动回退到有效选项。
		setModel((current) => {
			if (modelOptions.some((option) => option.value === current)) {
				return current;
			}
			return modelOptions[0]?.value ?? '';
		});
	}, [modelOptions]);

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
					<TextareaAutosize
						minRows={4}
						maxRows={10}
						value={input}
						onChange={(event) => {
							setInput(event.target.value);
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
							className={clsx(styles.sendButton, !input.trim() && styles.sendButtonDisabled)}
							disabled={!input.trim()}
						>
							<SendIcon className={styles.sendIcon} />
						</Button>
					</div>
				</div>
			</div>
		</section>
	);
}
