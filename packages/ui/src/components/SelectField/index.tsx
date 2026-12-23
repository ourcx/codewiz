import React from 'react';
import { Flex, Select, Text } from '@radix-ui/themes';

export interface SelectOption {
	value: string;
	label: string;
	description?: string;
	disabled?: boolean;
}

export interface SelectFieldProps {
	id?: string;
	label?: string;
	hint?: string;
	placeholder?: string;
	value: string;
	options: readonly SelectOption[];
	disabled?: boolean;
	variant?: 'surface' | 'soft' | 'ghost';
	size?: '1' | '2';
	className?: string;
	onChange: (value: string) => void;
}

export function SelectField({
	id,
	label,
	hint,
	placeholder = '请选择…',
	value,
	options,
	disabled = false,
	variant = 'surface',
	size = '2',
	className,
	onChange,
}: SelectFieldProps) {
	const autoId = React.useId();
	const fieldId = id ?? autoId;

	return (
		<Flex direction="column" gap="1" className={className}>
			{label ? (
				<Text as="label" htmlFor={fieldId} size="1" weight="medium" color="gray">
					{label}
				</Text>
			) : null}
			<Select.Root size={size} value={value} onValueChange={onChange} disabled={disabled}>
				<Select.Trigger
					id={fieldId}
					variant={variant}
					color="gray"
					placeholder={placeholder}
					style={{
						width: variant === 'ghost' ? 'auto' : '100%',
						margin: 0,
						cursor: 'pointer',
					}}
				/>
				<Select.Content position="popper" variant="soft" highContrast={false}>
					{options.map((option) => (
						<Select.Item key={option.value} value={option.value} disabled={option.disabled}>
							{option.label}
						</Select.Item>
					))}
				</Select.Content>
			</Select.Root>
			{hint ? (
				<Text size="1" color="gray">
					{hint}
				</Text>
			) : null}
		</Flex>
	);
}
