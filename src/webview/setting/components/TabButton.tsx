import clsx from 'clsx';
import type { ReactElement } from 'react';
import { Button } from '../../components/Button';
import styles from '../style.module.css';
import type { SettingsTab } from '../types';

type TabButtonProps = {
	active: boolean;
	label: string;
	icon: SettingsTab;
	onClick: () => void;
};

export function TabButton({ active, label, icon, onClick }: TabButtonProps) {
	return (
		<Button
			className={clsx(styles.settingsTab, active && styles.settingsTabActive)}
			aria-pressed={active}
			aria-label={label}
			title={label}
			onClick={onClick}
		>
			<SidebarIcon type={icon} />
		</Button>
	);
}

// 只放路径，描边/线帽这些公共属性统一提到外层 <svg> 上，省得每个 path 重复写一遍。
const ICON_PATHS: Record<SettingsTab, ReactElement> = {
	// 滑块：三条轨道 + 三个滑块手柄
	api: (
		<>
			<path d="M6 8h12M6 12h12M6 16h12" />
			<path d="M9.5 6.5v3M15 10.5v3M11 14.5v3" />
		</>
	),
	// 双勾
	codewiz: (
		<>
			<path d="m5 12.5 3 3 7-7" />
			<path d="m11.5 15.5 7-7" />
		</>
	),
	// 子代理
	subagent: (
		<>
			<circle cx="12" cy="7.2" r="2.2" />
			<path d="M7 17.8a5 5 0 0 1 10 0" />
			<path d="M5.5 12h-1.8M20.3 12h-1.8M12 20.3v-1.8" />
		</>
	),
	// 框内光标
	select: (
		<>
			<rect x="5.5" y="5.5" width="13" height="13" rx="3" />
			<path d="m10 9.5 5.5 2.4-2.2.9-.9 2.2z" fill="currentColor" stroke="none" />
		</>
	),
	// 终端
	terminal: (
		<>
			<rect x="5" y="5.5" width="14" height="13" rx="2.5" />
			<path d="m8.5 10 2 2-2 2M12.5 14.5h3.5" />
		</>
	),
	// 扳手
	tools: (
		<path d="M15.4 7.6a1 1 0 0 0 0 1.4l1.1 1.1a1 1 0 0 0 1.4 0l2.6-2.6a5 5 0 0 1-6.6 6.6l-5.2 5.2a1.8 1.8 0 0 1-2.5-2.5l5.2-5.2a5 5 0 0 1 6.6-6.6L15.4 7.6z" />
	),
	// 信息
	about: (
		<>
			<circle cx="12" cy="12" r="6.8" />
			<path d="M12 11.2v4.2" />
			<path d="M12 8.6h.01" strokeWidth="2" />
		</>
	),
};

export function SidebarIcon({ type }: { type: SettingsTab }) {
	const paths = ICON_PATHS[type];
	if (!paths) {
		return null;
	}

	return (
		<svg
			className={styles.settingsTabIcon}
			viewBox="0 0 24 24"
			width="18"
			height="18"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.6"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			{/* 整体按中心缩到 0.85，图标在 tab 里不会显得撑满。想再小改这个系数即可，不用挨个改路径。 */}
			<g transform="translate(12 12) scale(0.85) translate(-12 -12)">{paths}</g>
		</svg>
	);
}
