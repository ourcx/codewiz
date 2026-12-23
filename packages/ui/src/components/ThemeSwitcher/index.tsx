import { Flex, SegmentedControl, Tooltip } from '@radix-ui/themes';
import { Monitor, Moon, Sun, Terminal } from 'lucide-react';
import { isVsCodeWebviewHost, type ThemeMode } from '../../tokens/theme.js';

export interface ThemeSwitcherProps {
	value: ThemeMode;
	onChange: (mode: ThemeMode) => void;
	showVsCodeOption?: boolean;
	compact?: boolean;
	className?: string;
}

const BASE_OPTIONS: ReadonlyArray<{ value: ThemeMode; label: string; icon: typeof Sun }> = [
	{ value: 'light', label: '浅色', icon: Sun },
	{ value: 'dark', label: '深色', icon: Moon },
	{ value: 'system', label: '跟随系统', icon: Monitor },
];

export function ThemeSwitcher({
	value,
	onChange,
	showVsCodeOption,
	compact = false,
	className,
}: ThemeSwitcherProps) {
	const includeVsCode = showVsCodeOption ?? isVsCodeWebviewHost();
	const options = includeVsCode
		? [...BASE_OPTIONS, { value: 'vscode' as const, label: 'VS Code', icon: Terminal }]
		: BASE_OPTIONS;

	return (
		<SegmentedControl.Root
			size="1"
			value={value}
			onValueChange={(next) => onChange(next as ThemeMode)}
			aria-label="界面主题"
			className={className}
		>
			{options.map((option) => {
				const Icon = option.icon;
				return (
					<SegmentedControl.Item key={option.value} value={option.value} aria-label={option.label}>
						{compact ? (
							<Tooltip content={option.label}>
								<Flex align="center" justify="center">
									<Icon size={13} strokeWidth={1.75} />
								</Flex>
							</Tooltip>
						) : (
							<Flex align="center" gap="1">
								<Icon size={12} strokeWidth={1.75} />
								<span>{option.label}</span>
							</Flex>
						)}
					</SegmentedControl.Item>
				);
			})}
		</SegmentedControl.Root>
	);
}
