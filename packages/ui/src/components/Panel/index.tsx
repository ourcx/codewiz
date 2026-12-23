import React from 'react';
import { Card, Flex, Heading, Text } from '@radix-ui/themes';

export type PanelVariant = 'surface' | 'elevated' | 'subtle' | 'ghost';
export type PanelPadding = 'normal' | 'compact' | 'none';

export interface PanelProps extends Omit<React.HTMLAttributes<HTMLElement>, 'title'> {
	title?: React.ReactNode;
	subtitle?: React.ReactNode;
	actions?: React.ReactNode;
	variant?: PanelVariant;
	padding?: PanelPadding;
}

export function Panel({
	title,
	subtitle,
	actions,
	variant = 'surface',
	padding = 'normal',
	className,
	children,
	style,
	...rest
}: PanelProps) {
	const hasHeader = Boolean(title || subtitle || actions);
	const cardVariant = variant === 'ghost' ? 'ghost' : variant === 'subtle' ? 'classic' : 'surface';
	const cardSize = padding === 'compact' ? '1' : '2';

	return (
		<Card
			size={cardSize}
			variant={cardVariant}
			className={className}
			style={{
				padding: padding === 'none' ? 0 : undefined,
				background:
					variant === 'ghost'
						? 'transparent'
						: variant === 'elevated'
							? 'var(--cw-bg-elevated)'
							: 'var(--cw-bg-surface)',
				boxShadow: variant === 'ghost' ? 'none' : 'var(--cw-shadow-sm)',
				...style,
			}}
			{...(rest as Record<string, unknown>)}
		>
			{hasHeader ? (
				<Flex align="center" justify="between" gap="3" mb={padding === 'none' ? '0' : '3'}>
					<Flex direction="column" gap="1" minWidth="0">
						{title ? (
							<Heading as="h3" size="2" weight="medium">
								{title}
							</Heading>
						) : null}
						{subtitle ? (
							<Text size="1" color="gray">
								{subtitle}
							</Text>
						) : null}
					</Flex>
					{actions ? (
						<Flex align="center" gap="2" flexShrink="0">
							{actions}
						</Flex>
					) : null}
				</Flex>
			) : null}
			{children}
		</Card>
	);
}

export interface EmptyStateProps extends React.HTMLAttributes<HTMLDivElement> {
	icon?: React.ReactNode;
	title: string;
	description?: string;
	action?: React.ReactNode;
}

export function EmptyState({
	icon,
	title,
	description,
	action,
	className,
	style,
	...rest
}: EmptyStateProps) {
	return (
		<Flex
			direction="column"
			align="center"
			justify="center"
			gap="2"
			py="7"
			px="5"
			className={className}
			style={{ textAlign: 'center', maxWidth: '42ch', margin: '0 auto', ...style }}
			{...rest}
		>
			{icon ? (
				<Flex
					align="center"
					justify="center"
					mb="1"
					style={{
						width: 36,
						height: 36,
						borderRadius: 'var(--cw-radius-lg)',
						background: 'var(--cw-bg-subtle)',
						color: 'var(--cw-fg-muted)',
					}}
					aria-hidden="true"
				>
					{icon}
				</Flex>
			) : null}
			<Text size="2" weight="medium" style={{ color: 'var(--cw-fg-primary)' }}>
				{title}
			</Text>
			{description ? (
				<Text size="1" color="gray" style={{ lineHeight: 1.6, textWrap: 'pretty' }}>
					{description}
				</Text>
			) : null}
			{action ? (
				<Flex align="center" justify="center" gap="2" mt="2" wrap="wrap">
					{action}
				</Flex>
			) : null}
		</Flex>
	);
}
