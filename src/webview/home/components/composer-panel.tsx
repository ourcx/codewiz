import React from 'react';
import clsx from 'clsx';
import TextareaAutosize from 'react-textarea-autosize';

import type { SelectOption, ShortcutAction } from '../config';
import styles from '../style.module.css';
import { ChevronDownIcon, CommandIcon, ContextIcon, FileIcon, ImageIcon, SendIcon } from './icons';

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
									<button
										key={action.id}
										type="button"
										className={styles.shortcutIconButton}
										title={action.label}
										aria-label={action.label}
									>
										<Icon className={styles.shortcutIcon} />
									</button>
								);
							})}
						</div>
						<button
							type="button"
							className={clsx(styles.sendButton, !input.trim() && styles.sendButtonDisabled)}
							disabled={!input.trim()}
						>
							<SendIcon className={styles.sendIcon} />
						</button>
					</div>
				</div>
			</div>
		</section>
	);
}

type SelectFieldProps = {
	label: string;
	size?: 'compact' | 'wide';
	value: string;
	options: SelectOption[];
	onChange: (value: string) => void;
};

function SelectField({ label, size = 'wide', value, options, onChange }: SelectFieldProps) {
	const [open, setOpen] = React.useState(false);
	const fieldRef = React.useRef<HTMLDivElement | null>(null);
	const listboxId = React.useId();
	const selectedOption = options.find((option) => option.value === value) ?? options[0];

	React.useEffect(() => {
		if (!open) {
			return;
		}

		const handlePointerDown = (event: MouseEvent) => {
			if (!fieldRef.current?.contains(event.target as Node)) {
				setOpen(false);
			}
		};

		const handleEscape = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				setOpen(false);
			}
		};

		window.addEventListener('mousedown', handlePointerDown);
		window.addEventListener('keydown', handleEscape);

		return () => {
			window.removeEventListener('mousedown', handlePointerDown);
			window.removeEventListener('keydown', handleEscape);
		};
	}, [open]);

	return (
		<div
			className={clsx(
				styles.selectField,
				size === 'compact' ? styles.selectFieldCompact : styles.selectFieldWide
			)}
			ref={fieldRef}
		>
			<div className={styles.selectWrap}>
				<button
					type="button"
					className={clsx(styles.selectTrigger, open && styles.selectTriggerOpen)}
					aria-label={label}
					aria-haspopup="listbox"
					aria-expanded={open}
					onClick={() => {
						setOpen((current) => !current);
					}}
				>
					<span className={styles.selectMeta}>{label}</span>
					<span className={styles.selectDivider} />
					<span id={listboxId} className={styles.selectValue}>
						{selectedOption?.label ?? ''}
					</span>
					<ChevronDownIcon className={styles.selectIcon} />
				</button>
				{open ? (
					<div className={styles.selectDropdown} role="listbox" aria-label={label}>
						{options.map((option) => (
							<button
								key={option.value}
								type="button"
								role="option"
								aria-selected={option.value === value}
								className={clsx(styles.selectOption, option.value === value && styles.selectOptionActive)}
								onClick={() => {
									onChange(option.value);
									setOpen(false);
								}}
							>
								{option.label}
							</button>
						))}
					</div>
				) : null}
			</div>
		</div>
	);
}