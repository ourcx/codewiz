import React from 'react';
import clsx from 'clsx';
import type { AgentBackendId, SwarmMemberRole, SwarmMemberState } from '../models/workbench.js';
import { AGENT_AVATAR_DATA_URIS, type AgentAvatarPreset } from './avatar-data.js';
import { CodeWizLogoIcon, EngineBrandIcon } from './brand-icons.js';
import styles from './assets.module.css';

export type AgentAvatarShape = 'rounded' | 'circle';

export interface AgentAvatarProps extends Omit<React.HTMLAttributes<HTMLSpanElement>, 'children'> {
	/** Member/author display name used for automatic role/preset inference and alt text. */
	name?: string;
	/** Explicit Swarm role or special actor kind ('user' | 'system'). */
	role?: SwarmMemberRole | 'user' | 'system';
	/** Explicit pixel-art robot preset override. */
	preset?: AgentAvatarPreset;
	/** Agent engine backend; when `showBackendBadge` is true, renders a corner brand emblem. */
	backend?: AgentBackendId | string;
	/** Live Swarm member state for an optional corner status dot. */
	state?: SwarmMemberState;
	/** Avatar square dimension in px (default 28). */
	size?: number;
	/** Corner geometry: 'rounded' (Antigravity squircle) or 'circle'. */
	shape?: AgentAvatarShape;
	/** Show a mini EngineBrandIcon badge in the bottom-right corner. */
	showBackendBadge?: boolean;
	/** Show a live status dot in the bottom-right corner (ignored when showBackendBadge is true). */
	showStatusDot?: boolean;
	/** Optional custom image src overriding the built-in pixel-art avatar. */
	src?: string;
	/** Accessible alt text for the avatar image. */
	alt?: string;
}

const VERIFIER_PATTERN = /(verifier|verify|review|audit|guard|monitor)/i;
const QA_PATTERN = /(^|[-_\s])(qa|test|check)($|[-_\s])/i;
const BROWSER_PATTERN =
	/(browser|live|skydive|explorer|explore|visual|asset|design|ui|web|screen)/i;
const COORDINATOR_PATTERN = /(coordinator|orchestrator|lead|captain|manager|commander)/i;

/**
 * Deterministically maps a Swarm member's role or roster name to one of the 4 pixel-art robot presets:
 * - coordinator -> warm amber gold
 * - verifier / review / monitor -> emerald shield
 * - browser / live / skydive / explorer / ui -> violet-blue lens
 * - coder / worker / default -> cyber cyan-blue
 */
export function resolveAgentAvatarPreset(input: {
	name?: string;
	role?: SwarmMemberRole | 'user' | 'system';
	preset?: AgentAvatarPreset;
}): AgentAvatarPreset {
	if (input.preset) {
		return input.preset;
	}
	const name = (input.name ?? '').trim();
	if (input.role === 'coordinator' || COORDINATOR_PATTERN.test(name)) {
		return 'coordinator';
	}
	if (input.role === 'verifier' || input.role === 'monitor' || VERIFIER_PATTERN.test(name)) {
		return 'verifier';
	}
	if (BROWSER_PATTERN.test(name)) {
		return 'browser';
	}
	if (QA_PATTERN.test(name)) {
		return 'verifier';
	}
	return 'coder';
}

const PRESET_RING_CLASS: Record<AgentAvatarPreset, string> = {
	coordinator: styles.avatarRingCoordinator,
	coder: styles.avatarRingCoder,
	verifier: styles.avatarRingVerifier,
	browser: styles.avatarRingBrowser,
};

const STATE_DOT_CLASS: Record<SwarmMemberState, string> = {
	working: styles.statusWorking,
	waiting: styles.statusWaiting,
	stopped: styles.statusStopped,
	killed: styles.statusKilled,
};

function getUserInitial(name?: string): string {
	const cleaned = (name ?? '').trim();
	if (!cleaned || cleaned.toLowerCase() === 'user') {
		return 'U';
	}
	return cleaned.slice(0, 1).toUpperCase();
}

/**
 * Renders a crisp pixel-art Agent avatar with automatic role/name mapping,
 * subtle role-tinted ring, optional corner EngineBrandIcon badge or live status dot,
 * and graceful handling for 'user' and 'system' actors.
 */
export function AgentAvatar({
	name,
	role,
	preset,
	backend,
	state,
	size = 28,
	shape = 'rounded',
	showBackendBadge = false,
	showStatusDot,
	src,
	alt,
	className,
	style,
	...rest
}: AgentAvatarProps) {
	const normalizedName = (name ?? '').trim().toLowerCase();
	const isUser = !preset && !src && (role === 'user' || normalizedName === 'user');
	const isSystem = !preset && !src && (role === 'system' || normalizedName === 'system');
	const resolvedPreset = resolveAgentAvatarPreset({ name, role, preset });
	const resolvedSrc = src ?? AGENT_AVATAR_DATA_URIS[resolvedPreset];
	const resolvedAlt = alt ?? (name ? `${name} avatar` : `${resolvedPreset} agent avatar`);
	const shapeClass = shape === 'circle' ? styles.shapeCircle : styles.shapeRounded;

	const shouldShowBackendBadge = Boolean(showBackendBadge && backend);
	const shouldShowStatusDot = !shouldShowBackendBadge && Boolean(showStatusDot ?? state);
	const badgeSize = Math.max(12, Math.round(size * 0.44));
	const badgeIconSize = Math.max(9, badgeSize - 4);

	return (
		<span
			className={clsx(styles.avatarRoot, className)}
			style={{ width: size, height: size, ...style }}
			data-avatar-preset={isUser ? 'user' : isSystem ? 'system' : resolvedPreset}
			{...rest}
		>
			{isUser ? (
				<span
					className={clsx(styles.avatarFrame, shapeClass, styles.avatarUserFrame)}
					style={{ fontSize: Math.max(10, Math.round(size * 0.44)) }}
					aria-label={resolvedAlt}
				>
					{getUserInitial(name)}
				</span>
			) : isSystem ? (
				<span
					className={clsx(styles.avatarFrame, shapeClass, styles.avatarSystemFrame)}
					aria-label={resolvedAlt}
				>
					<CodeWizLogoIcon size={Math.max(12, Math.round(size * 0.68))} />
				</span>
			) : (
				<span className={clsx(styles.avatarFrame, shapeClass, PRESET_RING_CLASS[resolvedPreset])}>
					<img
						src={resolvedSrc}
						alt={resolvedAlt}
						width={size}
						height={size}
						loading="eager"
						decoding="async"
						draggable={false}
						className={styles.avatarImg}
					/>
				</span>
			)}

			{shouldShowBackendBadge && backend ? (
				<span
					className={styles.avatarCornerBadge}
					style={{ width: badgeSize, height: badgeSize }}
					title={`Backend: ${backend}`}
				>
					<EngineBrandIcon backend={backend} size={badgeIconSize} />
				</span>
			) : null}

			{shouldShowStatusDot && state ? (
				<span className={clsx(styles.avatarStatusDot, STATE_DOT_CLASS[state])} aria-hidden="true" />
			) : null}
		</span>
	);
}
