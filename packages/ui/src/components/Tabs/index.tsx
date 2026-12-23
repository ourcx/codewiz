import React from 'react';
import { Badge as RadixBadge, Flex, SegmentedControl, Tabs as RadixTabs } from '@radix-ui/themes';

export type TabsVariant = 'underline' | 'pill' | 'segmented';

export interface TabItem<T extends string = string> {
	id: T;
	label: string;
	icon?: React.ReactNode;
	count?: number;
	attention?: boolean;
	disabled?: boolean;
}

export interface TabsProps<T extends string = string> {
	items: readonly TabItem<T>[];
	value: T;
	onChange: (value: T) => void;
	variant?: TabsVariant;
	ariaLabel?: string;
	className?: string;
}

export function Tabs<T extends string = string>({
	items,
	value,
	onChange,
	variant = 'underline',
	ariaLabel,
	className,
}: TabsProps<T>) {
	if (variant === 'segmented' || variant === 'pill') {
		return (
			<SegmentedControl.Root
				size="1"
				value={value}
				onValueChange={(next) => {
					const target = items.find((item) => item.id === next);
					if (target && !target.disabled) {
						onChange(next as T);
					}
				}}
				aria-label={ariaLabel}
				className={className}
			>
				{items.map((item) => (
					<SegmentedControl.Item
						key={item.id}
						value={item.id}
						aria-disabled={item.disabled || undefined}
					>
						<Flex align="center" gap="1">
							{item.icon}
							<span>{item.label}</span>
							{item.count !== undefined && item.count > 0 ? (
								<RadixBadge
									size="1"
									radius="full"
									variant="soft"
									color={item.attention ? 'amber' : 'gray'}
								>
									{item.count}
								</RadixBadge>
							) : null}
						</Flex>
					</SegmentedControl.Item>
				))}
			</SegmentedControl.Root>
		);
	}

	return (
		<RadixTabs.Root
			value={value}
			onValueChange={(next) => onChange(next as T)}
			className={className}
		>
			<RadixTabs.List size="1" aria-label={ariaLabel}>
				{items.map((item) => (
					<RadixTabs.Trigger key={item.id} value={item.id} disabled={item.disabled}>
						<Flex align="center" gap="1">
							{item.icon}
							<span>{item.label}</span>
							{item.count !== undefined && item.count > 0 ? (
								<RadixBadge
									size="1"
									radius="full"
									variant="soft"
									color={item.attention ? 'amber' : 'gray'}
								>
									{item.count}
								</RadixBadge>
							) : null}
						</Flex>
					</RadixTabs.Trigger>
				))}
			</RadixTabs.List>
		</RadixTabs.Root>
	);
}
