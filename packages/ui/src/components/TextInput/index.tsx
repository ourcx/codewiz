import React from 'react';
import { Flex, Text, TextArea as RadixTextArea, TextField } from '@radix-ui/themes';

export interface TextInputProps extends Omit<
	React.InputHTMLAttributes<HTMLInputElement>,
	'onChange' | 'size' | 'color'
> {
	label?: string;
	hint?: string;
	error?: string;
	prefixSlot?: React.ReactNode;
	suffixSlot?: React.ReactNode;
	onChange?: (value: string, event: React.ChangeEvent<HTMLInputElement>) => void;
}

export const TextInput = React.forwardRef<HTMLInputElement, TextInputProps>(function TextInput(
	{
		id,
		label,
		hint,
		error,
		prefixSlot,
		suffixSlot,
		disabled,
		className,
		onChange,
		value,
		defaultValue,
		placeholder,
		type,
		required,
		name,
		autoFocus,
		readOnly,
		...rest
	},
	ref,
) {
	const autoId = React.useId();
	const inputId = id ?? autoId;

	return (
		<Flex direction="column" gap="1" className={className}>
			{label ? (
				<Text as="label" htmlFor={inputId} size="1" weight="medium" color="gray">
					{label}
				</Text>
			) : null}
			<TextField.Root
				ref={ref}
				id={inputId}
				size="2"
				variant="surface"
				color={error ? 'red' : undefined}
				disabled={disabled}
				value={value as string | number | undefined}
				defaultValue={defaultValue as string | number | undefined}
				placeholder={placeholder}
				type={
					type as
						| 'number'
						| 'search'
						| 'time'
						| 'text'
						| 'hidden'
						| 'date'
						| 'datetime-local'
						| 'email'
						| 'month'
						| 'password'
						| 'tel'
						| 'url'
						| 'week'
						| undefined
				}
				required={required}
				name={name}
				autoFocus={autoFocus}
				readOnly={readOnly}
				aria-invalid={Boolean(error) || undefined}
				onChange={(event) => onChange?.(event.target.value, event)}
				{...(rest as Record<string, unknown>)}
			>
				{prefixSlot ? <TextField.Slot side="left">{prefixSlot}</TextField.Slot> : null}
				{suffixSlot ? <TextField.Slot side="right">{suffixSlot}</TextField.Slot> : null}
			</TextField.Root>
			{error ? (
				<Text size="1" color="red" role="alert">
					{error}
				</Text>
			) : hint ? (
				<Text size="1" color="gray">
					{hint}
				</Text>
			) : null}
		</Flex>
	);
});

export interface TextareaProps extends Omit<
	React.TextareaHTMLAttributes<HTMLTextAreaElement>,
	'onChange' | 'color'
> {
	label?: string;
	hint?: string;
	error?: string;
	onChange?: (value: string, event: React.ChangeEvent<HTMLTextAreaElement>) => void;
}

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
	{ id, label, hint, error, disabled, className, onChange, rows = 3, ...rest },
	ref,
) {
	const autoId = React.useId();
	const inputId = id ?? autoId;

	return (
		<Flex direction="column" gap="1" className={className}>
			{label ? (
				<Text as="label" htmlFor={inputId} size="1" weight="medium" color="gray">
					{label}
				</Text>
			) : null}
			<RadixTextArea
				ref={ref}
				id={inputId}
				size="2"
				variant="surface"
				color={error ? 'red' : undefined}
				rows={rows}
				disabled={disabled}
				aria-invalid={Boolean(error) || undefined}
				onChange={(event) => onChange?.(event.target.value, event)}
				{...(rest as Record<string, unknown>)}
			/>
			{error ? (
				<Text size="1" color="red" role="alert">
					{error}
				</Text>
			) : hint ? (
				<Text size="1" color="gray">
					{hint}
				</Text>
			) : null}
		</Flex>
	);
});
