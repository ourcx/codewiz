import React from 'react';
import { Button as RadixButton, IconButton as RadixIconButton } from '@radix-ui/themes';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'icon';
export type ButtonSize = 'sm' | 'md';

export interface ButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'color'> {
	variant?: ButtonVariant;
	size?: ButtonSize;
	loading?: boolean;
	active?: boolean;
	fullWidth?: boolean;
	iconLeft?: React.ReactNode;
	iconRight?: React.ReactNode;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button(
	{
		variant = 'secondary',
		size = 'md',
		loading = false,
		active = false,
		fullWidth = false,
		iconLeft,
		iconRight,
		type = 'button',
		disabled,
		className,
		style,
		children,
		...rest
	},
	ref,
) {
	const radixSize = size === 'sm' ? '1' : '2';

	if (variant === 'icon') {
		return (
			<RadixIconButton
				ref={ref}
				type={type}
				size={radixSize}
				variant={active ? 'soft' : 'ghost'}
				color={active ? 'indigo' : 'gray'}
				loading={loading}
				disabled={disabled}
				aria-pressed={active ? true : rest['aria-pressed']}
				className={className}
				style={{ margin: 0, cursor: disabled ? 'not-allowed' : 'pointer', ...style }}
				{...rest}
			>
				{iconLeft}
				{children}
				{iconRight}
			</RadixIconButton>
		);
	}

	const radixVariant =
		variant === 'primary'
			? 'solid'
			: variant === 'secondary'
				? 'soft'
				: variant === 'danger'
					? 'soft'
					: active
						? 'soft'
						: 'ghost';

	const radixColor =
		variant === 'primary' ? 'blue' : variant === 'danger' ? 'red' : active ? 'blue' : 'gray';

	return (
		<RadixButton
			ref={ref}
			type={type}
			size={radixSize}
			variant={radixVariant}
			color={radixColor}
			loading={loading}
			disabled={disabled}
			aria-pressed={active ? true : rest['aria-pressed']}
			className={className}
			style={{
				width: fullWidth ? '100%' : undefined,
				margin: 0,
				cursor: disabled ? 'not-allowed' : 'pointer',
				...style,
			}}
			{...rest}
		>
			{!loading ? iconLeft : null}
			{children}
			{!loading ? iconRight : null}
		</RadixButton>
	);
});
