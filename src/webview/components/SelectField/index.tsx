import clsx from 'clsx';
import React from 'react';
import { Button } from '../Button';
import { ChevronDownIcon } from '../../home/components/icons';
import type { SelectOption } from '../../home/config';
import styles from './style.module.css';

export type SelectFieldProps = {
	label: string;
	ariaLabel?: string;
	showLabel?: boolean;
	size?: 'compact' | 'wide';
	value: string;
	options: SelectOption[];
	onChange: (value: string) => void;
};

export function SelectField({
	label,
	ariaLabel,
	showLabel = true,
	size = 'wide',
	value,
	options,
	onChange,
}: SelectFieldProps) {
	const [open, setOpen] = React.useState(false);
	const fieldRef = React.useRef<HTMLDivElement | null>(null);
	const listboxId = React.useId();
	const selectedOption = options.find((option) => option.value === value) ?? options[0];
	const accessibleLabel = ariaLabel ?? label;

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
				size === 'compact' ? styles.selectFieldCompact : styles.selectFieldWide,
			)}
			ref={fieldRef}
		>
			<div className={styles.selectWrap}>
				<Button
					className={clsx(styles.selectTrigger, open && styles.selectTriggerOpen)}
					aria-label={accessibleLabel}
					aria-haspopup="listbox"
					aria-expanded={open}
					onClick={() => {
						setOpen((current) => !current);
					}}
				>
					{showLabel ? <span className={styles.selectMeta}>{label}</span> : null}
					{showLabel ? <span className={styles.selectDivider} /> : null}
					<span id={listboxId} className={styles.selectValue}>
						{selectedOption?.label ?? ''}
					</span>
					<ChevronDownIcon className={styles.selectIcon} />
				</Button>
				{open ? (
					<div className={styles.selectDropdown} role="listbox" aria-label={accessibleLabel}>
						{options.map((option) => (
							<Button
								key={option.value}
								role="option"
								aria-selected={option.value === value}
								className={clsx(
									styles.selectOption,
									option.value === value && styles.selectOptionActive,
								)}
								onClick={() => {
									onChange(option.value);
									setOpen(false);
								}}
							>
								{option.label}
							</Button>
						))}
					</div>
				) : null}
			</div>
		</div>
	);
}
