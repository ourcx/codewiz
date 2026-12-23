import React from 'react';
import clsx from 'clsx';
import { Badge as RadixBadge, Flex, Text } from '@radix-ui/themes';
import styles from './style.module.css';

export type BadgeTone = 'neutral' | 'accent' | 'info' | 'success' | 'warning' | 'danger';
export type BadgeSize = 'sm' | 'md';

export interface BadgeProps extends Omit<React.HTMLAttributes<HTMLSpanElement>, 'color'> {
	tone?: BadgeTone;
	size?: BadgeSize;
	dot?: boolean;
}

const TONE_COLOR: Record<BadgeTone, 'gray' | 'blue' | 'cyan' | 'green' | 'amber' | 'red'> = {
	neutral: 'gray',
	accent: 'blue',
	info: 'cyan',
	success: 'green',
	warning: 'amber',
	danger: 'red',
};

export function Badge({
	tone = 'neutral',
	size = 'sm',
	dot = false,
	className,
	children,
	...rest
}: BadgeProps) {
	return (
		<RadixBadge
			variant="soft"
			color={TONE_COLOR[tone]}
			size={size === 'sm' ? '1' : '2'}
			radius="full"
			className={className}
			{...(rest as Record<string, unknown>)}
		>
			{dot ? <span className={styles.dotInline} aria-hidden="true" /> : null}
			{children}
		</RadixBadge>
	);
}

export type StatusDotState =
	| 'idle'
	| 'waiting'
	| 'working'
	| 'running'
	| 'success'
	| 'warning'
	| 'error'
	| 'stopped'
	| 'killed';

const STATUS_DOT_TONE: Record<StatusDotState, { className: string; defaultPulse: boolean }> = {
	idle: { className: styles.dotNeutral, defaultPulse: false },
	waiting: { className: styles.dotSuccess, defaultPulse: false },
	working: { className: styles.dotAccent, defaultPulse: true },
	running: { className: styles.dotSuccess, defaultPulse: false },
	success: { className: styles.dotSuccess, defaultPulse: false },
	warning: { className: styles.dotWarning, defaultPulse: true },
	error: { className: styles.dotDanger, defaultPulse: false },
	stopped: { className: styles.dotNeutral, defaultPulse: false },
	killed: { className: styles.dotDanger, defaultPulse: false },
};

export interface StatusDotProps extends React.HTMLAttributes<HTMLSpanElement> {
	status: StatusDotState;
	label?: string;
	pulse?: boolean;
}

export function StatusDot({ status, label, pulse, className, ...rest }: StatusDotProps) {
	const visual = STATUS_DOT_TONE[status];
	const shouldPulse = pulse ?? visual.defaultPulse;

	return (
		<Flex
			as="span"
			align="center"
			gap="2"
			className={clsx(styles.statusDotWrap, className)}
			{...rest}
		>
			<span
				className={clsx(styles.dot, visual.className, shouldPulse && styles.dotPulse)}
				aria-hidden="true"
			/>
			{label ? (
				<Text size="1" color="gray">
					{label}
				</Text>
			) : null}
		</Flex>
	);
}
