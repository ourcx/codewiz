import React, { useId } from 'react';
import clsx from 'clsx';
import type { AgentBackendId } from '../models/workbench.js';
import styles from './assets.module.css';

export interface BrandIconProps extends Omit<React.SVGProps<SVGSVGElement>, 'children'> {
	size?: number;
}

function normalizeSvgId(rawId: string): string {
	return rawId.replace(/[^a-zA-Z0-9_-]/g, '');
}

/**
 * CodeWiz brand mark: sculpted luminous sapphire-to-violet hex prism enclosing
 * an ascending neural spark. Crisp from 14px chrome icons up to 64px splash marks.
 */
export function CodeWizLogoIcon({ size = 18, className, ...rest }: BrandIconProps) {
	const uid = normalizeSvgId(useId());
	const bgGrad = `cw-logo-bg-${uid}`;
	const rimGrad = `cw-logo-rim-${uid}`;
	const sparkGrad = `cw-logo-spark-${uid}`;

	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			xmlns="http://www.w3.org/2000/svg"
			className={clsx(styles.brandIcon, className)}
			aria-hidden={rest['aria-label'] ? undefined : true}
			focusable="false"
			{...rest}
		>
			<defs>
				<linearGradient id={bgGrad} x1="3" y1="2" x2="21" y2="22" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="hsl(204, 94%, 60%)" />
					<stop offset="52%" stopColor="hsl(224, 90%, 58%)" />
					<stop offset="100%" stopColor="hsl(258, 82%, 60%)" />
				</linearGradient>
				<linearGradient id={rimGrad} x1="12" y1="2" x2="12" y2="22" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="hsla(204, 100%, 96%, 0.55)" />
					<stop offset="100%" stopColor="hsla(258, 90%, 88%, 0.1)" />
				</linearGradient>
				<linearGradient id={sparkGrad} x1="7" y1="6" x2="17" y2="18" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="hsl(0, 0%, 100%)" />
					<stop offset="100%" stopColor="hsl(204, 100%, 88%)" />
				</linearGradient>
			</defs>
			<path
				d="M10.75 2.45a2.5 2.5 0 0 1 2.5 0l6.65 3.84a2.5 2.5 0 0 1 1.25 2.17v7.08a2.5 2.5 0 0 1-1.25 2.17l-6.65 3.84a2.5 2.5 0 0 1-2.5 0L4.1 17.71a2.5 2.5 0 0 1-1.25-2.17V8.46A2.5 2.5 0 0 1 4.1 6.29l6.65-3.84Z"
				fill={`url(#${bgGrad})`}
				stroke={`url(#${rimGrad})`}
				strokeWidth="0.9"
			/>
			<path
				d="M12 5.9C12.32 9.48 14.52 11.68 18.1 12C14.52 12.32 12.32 14.52 12 18.1C11.68 14.52 9.48 12.32 5.9 12C9.48 11.68 11.68 9.48 12 5.9Z"
				fill={`url(#${sparkGrad})`}
			/>
			<circle cx="16.85" cy="7.35" r="1.15" fill="hsla(192, 100%, 92%, 0.9)" />
		</svg>
	);
}

/**
 * Google Gemini 4-pointed astroid star with cyan -> Google blue -> indigo -> violet gradient
 * and a delicate upper-left specular sheen.
 */
export function GeminiSparkIcon({ size = 16, className, ...rest }: BrandIconProps) {
	const uid = normalizeSvgId(useId());
	const starGrad = `cw-gemini-star-${uid}`;
	const glowGrad = `cw-gemini-glow-${uid}`;

	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			xmlns="http://www.w3.org/2000/svg"
			className={clsx(styles.brandIcon, className)}
			aria-hidden={rest['aria-label'] ? undefined : true}
			focusable="false"
			{...rest}
		>
			<defs>
				<linearGradient
					id={starGrad}
					x1="3.2"
					y1="3.2"
					x2="20.8"
					y2="20.8"
					gradientUnits="userSpaceOnUse"
				>
					<stop offset="0%" stopColor="hsl(195, 96%, 60%)" />
					<stop offset="36%" stopColor="hsl(217, 94%, 60%)" />
					<stop offset="72%" stopColor="hsl(248, 86%, 66%)" />
					<stop offset="100%" stopColor="hsl(282, 82%, 68%)" />
				</linearGradient>
				<radialGradient
					id={glowGrad}
					cx="0"
					cy="0"
					r="1"
					gradientUnits="userSpaceOnUse"
					gradientTransform="translate(9.6 9.2) rotate(45) scale(10.5)"
				>
					<stop offset="0%" stopColor="hsla(196, 100%, 94%, 0.6)" />
					<stop offset="55%" stopColor="hsla(216, 100%, 84%, 0.14)" />
					<stop offset="100%" stopColor="hsla(248, 100%, 76%, 0)" />
				</radialGradient>
			</defs>
			<path
				d="M12 1.6C12.38 7.45 16.55 11.62 22.4 12C16.55 12.38 12.38 16.55 12 22.4C11.62 16.55 7.45 12.38 1.6 12C7.45 11.62 11.62 7.45 12 1.6Z"
				fill={`url(#${starGrad})`}
			/>
			<path
				d="M12 1.6C12.38 7.45 16.55 11.62 22.4 12C16.55 12.38 12.38 16.55 12 22.4C11.62 16.55 7.45 12.38 1.6 12C7.45 11.62 11.62 7.45 12 1.6Z"
				fill={`url(#${glowGrad})`}
			/>
		</svg>
	);
}

export interface CodexBrandIconProps extends BrandIconProps {
	/**
	 * 'emerald' renders the soft emerald-teal brand gradient;
	 * 'monochrome' uses `currentColor` (ink-black in light theme, crisp white in dark theme).
	 */
	variant?: 'emerald' | 'monochrome';
}

const CODEX_PETAL_ANGLES = [0, 60, 120, 180, 240, 300] as const;

/**
 * OpenAI / Codex precision 6-petal interlocking geometric knot.
 * Mathematically solved G1-continuous tangent arcs around a regular central hexagon.
 */
export function CodexBrandIcon({
	size = 16,
	variant = 'emerald',
	className,
	...rest
}: CodexBrandIconProps) {
	const uid = normalizeSvgId(useId());
	const strokeGrad = `cw-codex-stroke-${uid}`;
	const strokePaint = variant === 'monochrome' ? 'currentColor' : `url(#${strokeGrad})`;

	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			xmlns="http://www.w3.org/2000/svg"
			className={clsx(styles.brandIcon, className)}
			aria-hidden={rest['aria-label'] ? undefined : true}
			focusable="false"
			{...rest}
		>
			{variant === 'emerald' ? (
				<defs>
					<linearGradient
						id={strokeGrad}
						x1="3"
						y1="3"
						x2="21"
						y2="21"
						gradientUnits="userSpaceOnUse"
					>
						<stop offset="0%" stopColor="hsl(166, 72%, 50%)" />
						<stop offset="52%" stopColor="hsl(158, 66%, 44%)" />
						<stop offset="100%" stopColor="hsl(176, 68%, 42%)" />
					</linearGradient>
				</defs>
			) : null}
			<g stroke={strokePaint} strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
				{CODEX_PETAL_ANGLES.map((angle) => (
					<path
						key={angle}
						d="M10.76 9.85 L14.38 9.85 A3.52 3.52 0 1 0 11.12 5.02"
						transform={angle === 0 ? undefined : `rotate(${angle} 12 12)`}
					/>
				))}
			</g>
		</svg>
	);
}

/**
 * Pi Agent Core emblem: rounded squircle badge in warm periwinkle-to-violet tones
 * carrying a sculpted geometric `π` path (font-independent for pixel consistency).
 */
export function PiBrandIcon({ size = 16, className, ...rest }: BrandIconProps) {
	const uid = normalizeSvgId(useId());
	const bgGrad = `cw-pi-bg-${uid}`;
	const rimGrad = `cw-pi-rim-${uid}`;

	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			xmlns="http://www.w3.org/2000/svg"
			className={clsx(styles.brandIcon, className)}
			aria-hidden={rest['aria-label'] ? undefined : true}
			focusable="false"
			{...rest}
		>
			<defs>
				<linearGradient
					id={bgGrad}
					x1="2.5"
					y1="2"
					x2="21.5"
					y2="22"
					gradientUnits="userSpaceOnUse"
				>
					<stop offset="0%" stopColor="hsl(228, 92%, 66%)" />
					<stop offset="52%" stopColor="hsl(248, 84%, 64%)" />
					<stop offset="100%" stopColor="hsl(274, 78%, 62%)" />
				</linearGradient>
				<linearGradient id={rimGrad} x1="12" y1="2" x2="12" y2="22" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="hsla(236, 100%, 96%, 0.48)" />
					<stop offset="100%" stopColor="hsla(270, 80%, 84%, 0.08)" />
				</linearGradient>
			</defs>
			<rect
				x="2"
				y="2"
				width="20"
				height="20"
				rx="6.2"
				fill={`url(#${bgGrad})`}
				stroke={`url(#${rimGrad})`}
				strokeWidth="0.9"
			/>
			{/* Sculpted geometric π */}
			<path
				d="M6.4 9.25C7.05 8.15 8.1 7.75 9.65 7.75H17.35"
				stroke="hsl(0, 0%, 100%)"
				strokeWidth="2.15"
				strokeLinecap="round"
			/>
			<path
				d="M9.9 8.15L9.15 15.85C9.06 16.65 8.65 17.15 7.95 17.35"
				stroke="hsl(0, 0%, 100%)"
				strokeWidth="2.1"
				strokeLinecap="round"
			/>
			<path
				d="M14.55 8.15V14.75C14.55 16.15 15.22 16.9 16.25 16.9C16.82 16.9 17.28 16.68 17.6 16.32"
				stroke="hsl(0, 0%, 100%)"
				strokeWidth="2.1"
				strokeLinecap="round"
			/>
		</svg>
	);
}

/**
 * TraeX crystalline prism mark: three faceted warm amber / coral / ruby-coral planes
 * with a bright specular ridge line.
 */
export function TraeBrandIcon({ size = 16, className, ...rest }: BrandIconProps) {
	const uid = normalizeSvgId(useId());
	const topFacet = `cw-trae-top-${uid}`;
	const leftFacet = `cw-trae-left-${uid}`;
	const rightFacet = `cw-trae-right-${uid}`;

	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			xmlns="http://www.w3.org/2000/svg"
			className={clsx(styles.brandIcon, className)}
			aria-hidden={rest['aria-label'] ? undefined : true}
			focusable="false"
			{...rest}
		>
			<defs>
				<linearGradient id={topFacet} x1="4" y1="3" x2="20" y2="11" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="hsl(44, 98%, 68%)" />
					<stop offset="100%" stopColor="hsl(28, 96%, 58%)" />
				</linearGradient>
				<linearGradient
					id={leftFacet}
					x1="4"
					y1="8"
					x2="13"
					y2="21.5"
					gradientUnits="userSpaceOnUse"
				>
					<stop offset="0%" stopColor="hsl(22, 94%, 60%)" />
					<stop offset="100%" stopColor="hsl(6, 86%, 54%)" />
				</linearGradient>
				<linearGradient
					id={rightFacet}
					x1="12"
					y1="10"
					x2="20.5"
					y2="20"
					gradientUnits="userSpaceOnUse"
				>
					<stop offset="0%" stopColor="hsl(10, 90%, 58%)" />
					<stop offset="100%" stopColor="hsl(348, 82%, 52%)" />
				</linearGradient>
			</defs>
			{/* Top prism crown */}
			<path
				d="M11.3 2.55a1.4 1.4 0 0 1 1.4 0l7.45 4.3a1 1 0 0 1 0 1.73l-7.45 4.3a1.4 1.4 0 0 1-1.4 0L3.85 8.58a1 1 0 0 1 0-1.73l7.45-4.3Z"
				fill={`url(#${topFacet})`}
			/>
			{/* Left coral facet */}
			<path
				d="M4.1 9.85l7.25 4.18a.7.7 0 0 1 .35.61v6.95a.8.8 0 0 1-1.2.69L4.25 18.7a1.5 1.5 0 0 1-.75-1.3v-6.95a.7.7 0 0 1 .6-.6Z"
				fill={`url(#${leftFacet})`}
			/>
			{/* Right ruby-coral facet */}
			<path
				d="M19.9 9.85a.7.7 0 0 1 .6.6v6.95a1.5 1.5 0 0 1-.75 1.3l-6.25 3.58a.8.8 0 0 1-1.2-.69v-6.95a.7.7 0 0 1 .35-.61l7.25-4.18Z"
				fill={`url(#${rightFacet})`}
			/>
			{/* Subtle crystal ridge glint */}
			<path
				d="M12 12.9V21.2M4.3 8.15L12 12.6L19.7 8.15"
				stroke="hsla(46, 100%, 94%, 0.55)"
				strokeWidth="0.9"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

/**
 * Antigravity-inspired warm gold-amber honeycomb cluster (3 interlocking rounded hex cells
 * + luminous central nexus) crafted for the Swarm tab and hive indicators.
 */
export function SwarmHexIcon({ size = 16, className, ...rest }: BrandIconProps) {
	const uid = normalizeSvgId(useId());
	const topHex = `cw-swarm-top-${uid}`;
	const leftHex = `cw-swarm-left-${uid}`;
	const rightHex = `cw-swarm-right-${uid}`;

	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			xmlns="http://www.w3.org/2000/svg"
			className={clsx(styles.brandIcon, className)}
			aria-hidden={rest['aria-label'] ? undefined : true}
			focusable="false"
			{...rest}
		>
			<defs>
				<linearGradient id={topHex} x1="8" y1="2" x2="16" y2="12" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="hsl(48, 98%, 68%)" />
					<stop offset="100%" stopColor="hsl(36, 95%, 54%)" />
				</linearGradient>
				<linearGradient
					id={leftHex}
					x1="3"
					y1="10.5"
					x2="11.5"
					y2="21.5"
					gradientUnits="userSpaceOnUse"
				>
					<stop offset="0%" stopColor="hsl(38, 96%, 60%)" />
					<stop offset="100%" stopColor="hsl(24, 90%, 50%)" />
				</linearGradient>
				<linearGradient
					id={rightHex}
					x1="12.5"
					y1="10.5"
					x2="21"
					y2="21.5"
					gradientUnits="userSpaceOnUse"
				>
					<stop offset="0%" stopColor="hsl(32, 96%, 58%)" />
					<stop offset="100%" stopColor="hsl(18, 88%, 48%)" />
				</linearGradient>
			</defs>
			{/* Top honeycomb cell (center 12, 7.1) */}
			<path
				d="M11.35 2.45a1.3 1.3 0 0 1 1.3 0l3.15 1.82a1.3 1.3 0 0 1 .65 1.13v3.63a1.3 1.3 0 0 1-.65 1.13l-3.15 1.82a1.3 1.3 0 0 1-1.3 0L8.2 10.16a1.3 1.3 0 0 1-.65-1.13V5.4a1.3 1.3 0 0 1 .65-1.13l3.15-1.82Z"
				fill={`url(#${topHex})`}
			/>
			{/* Bottom-left honeycomb cell (center 7.25, 15.35) */}
			<path
				d="M6.6 10.7a1.3 1.3 0 0 1 1.3 0l3.15 1.82a1.3 1.3 0 0 1 .65 1.13v3.63a1.3 1.3 0 0 1-.65 1.13L7.9 20.23a1.3 1.3 0 0 1-1.3 0l-3.15-1.82a1.3 1.3 0 0 1-.65-1.13v-3.63a1.3 1.3 0 0 1 .65-1.13L6.6 10.7Z"
				fill={`url(#${leftHex})`}
			/>
			{/* Bottom-right honeycomb cell (center 16.75, 15.35) */}
			<path
				d="M16.1 10.7a1.3 1.3 0 0 1 1.3 0l3.15 1.82a1.3 1.3 0 0 1 .65 1.13v3.63a1.3 1.3 0 0 1-.65 1.13l-3.15 1.82a1.3 1.3 0 0 1-1.3 0l-3.15-1.82a1.3 1.3 0 0 1-.65-1.13v-3.63a1.3 1.3 0 0 1 .65-1.13l3.15-1.82Z"
				fill={`url(#${rightHex})`}
			/>
			{/* Luminous hive center nexus */}
			<circle cx="12" cy="12.5" r="1.45" fill="hsla(50, 100%, 94%, 0.92)" />
		</svg>
	);
}

export interface EngineBrandIconProps extends BrandIconProps {
	backend: AgentBackendId | string;
	codexVariant?: 'emerald' | 'monochrome';
}

/**
 * Resolves the multi-color brand icon for a CodeWiz agent engine backend.
 */
export function EngineBrandIcon({
	backend,
	size = 16,
	codexVariant = 'emerald',
	...rest
}: EngineBrandIconProps) {
	const normalized = backend.trim().toLowerCase();
	switch (normalized) {
		case 'gemini':
			return <GeminiSparkIcon size={size} {...rest} />;
		case 'codex':
			return <CodexBrandIcon size={size} variant={codexVariant} {...rest} />;
		case 'traex':
			return <TraeBrandIcon size={size} {...rest} />;
		case 'pi':
			return <PiBrandIcon size={size} {...rest} />;
		default:
			return <CodeWizLogoIcon size={size} {...rest} />;
	}
}

export interface FileTypeVisualMeta {
	id: string;
	label: string;
	bgTop: string;
	bgBottom: string;
	fg: string;
	fontSize: number;
	kind: 'text' | 'image' | 'generic';
}

const FILE_TYPE_MAP: Record<string, FileTypeVisualMeta> = {
	ts: {
		id: 'ts',
		label: 'TS',
		bgTop: 'hsl(211, 86%, 56%)',
		bgBottom: 'hsl(214, 84%, 45%)',
		fg: 'hsl(0, 0%, 100%)',
		fontSize: 7.4,
		kind: 'text',
	},
	tsx: {
		id: 'tsx',
		label: 'TS',
		bgTop: 'hsl(202, 90%, 54%)',
		bgBottom: 'hsl(211, 86%, 45%)',
		fg: 'hsl(0, 0%, 100%)',
		fontSize: 7.4,
		kind: 'text',
	},
	js: {
		id: 'js',
		label: 'JS',
		bgTop: 'hsl(48, 96%, 58%)',
		bgBottom: 'hsl(42, 94%, 48%)',
		fg: 'hsl(220, 24%, 14%)',
		fontSize: 7.4,
		kind: 'text',
	},
	jsx: {
		id: 'jsx',
		label: 'JS',
		bgTop: 'hsl(46, 96%, 58%)',
		bgBottom: 'hsl(38, 92%, 48%)',
		fg: 'hsl(220, 24%, 14%)',
		fontSize: 7.4,
		kind: 'text',
	},
	rs: {
		id: 'rs',
		label: 'RS',
		bgTop: 'hsl(20, 90%, 56%)',
		bgBottom: 'hsl(12, 84%, 46%)',
		fg: 'hsl(0, 0%, 100%)',
		fontSize: 7.3,
		kind: 'text',
	},
	css: {
		id: 'css',
		label: 'CSS',
		bgTop: 'hsl(268, 82%, 62%)',
		bgBottom: 'hsl(262, 76%, 50%)',
		fg: 'hsl(0, 0%, 100%)',
		fontSize: 5.7,
		kind: 'text',
	},
	json: {
		id: 'json',
		label: '{}',
		bgTop: 'hsl(44, 94%, 56%)',
		bgBottom: 'hsl(36, 90%, 46%)',
		fg: 'hsl(220, 24%, 14%)',
		fontSize: 8.1,
		kind: 'text',
	},
	md: {
		id: 'md',
		label: 'MD',
		bgTop: 'hsl(215, 16%, 54%)',
		bgBottom: 'hsl(216, 18%, 42%)',
		fg: 'hsl(0, 0%, 100%)',
		fontSize: 6.9,
		kind: 'text',
	},
	html: {
		id: 'html',
		label: '<>',
		bgTop: 'hsl(14, 88%, 58%)',
		bgBottom: 'hsl(8, 82%, 48%)',
		fg: 'hsl(0, 0%, 100%)',
		fontSize: 7.6,
		kind: 'text',
	},
	py: {
		id: 'py',
		label: 'PY',
		bgTop: 'hsl(214, 78%, 54%)',
		bgBottom: 'hsl(220, 74%, 44%)',
		fg: 'hsl(48, 96%, 72%)',
		fontSize: 7.3,
		kind: 'text',
	},
	go: {
		id: 'go',
		label: 'GO',
		bgTop: 'hsl(192, 86%, 50%)',
		bgBottom: 'hsl(198, 84%, 40%)',
		fg: 'hsl(0, 0%, 100%)',
		fontSize: 7.1,
		kind: 'text',
	},
	sh: {
		id: 'sh',
		label: '>_',
		bgTop: 'hsl(152, 64%, 46%)',
		bgBottom: 'hsl(158, 62%, 36%)',
		fg: 'hsl(0, 0%, 100%)',
		fontSize: 7.4,
		kind: 'text',
	},
	yaml: {
		id: 'yaml',
		label: 'YM',
		bgTop: 'hsl(340, 78%, 58%)',
		bgBottom: 'hsl(334, 74%, 48%)',
		fg: 'hsl(0, 0%, 100%)',
		fontSize: 6.8,
		kind: 'text',
	},
	toml: {
		id: 'toml',
		label: 'TM',
		bgTop: 'hsl(28, 72%, 52%)',
		bgBottom: 'hsl(22, 68%, 42%)',
		fg: 'hsl(0, 0%, 100%)',
		fontSize: 6.8,
		kind: 'text',
	},
	image: {
		id: 'image',
		label: 'IMG',
		bgTop: 'hsl(172, 70%, 46%)',
		bgBottom: 'hsl(178, 68%, 36%)',
		fg: 'hsl(0, 0%, 100%)',
		fontSize: 6.4,
		kind: 'image',
	},
	generic: {
		id: 'generic',
		label: '',
		bgTop: 'hsl(215, 16%, 58%)',
		bgBottom: 'hsl(216, 16%, 46%)',
		fg: 'hsl(0, 0%, 100%)',
		fontSize: 6.8,
		kind: 'generic',
	},
};

export function resolveFileTypeMeta(filename: string): FileTypeVisualMeta {
	const cleaned = (filename.trim().split(/[?#]/)[0] ?? '').replace(/:\d+(?::\d+)?$/, '');
	const base = cleaned.split(/[\\/]/).pop()?.toLowerCase() ?? '';
	const dotIndex = base.lastIndexOf('.');
	const ext = dotIndex >= 0 ? base.slice(dotIndex + 1) : '';

	switch (ext) {
		case 'ts':
		case 'mts':
		case 'cts':
			return FILE_TYPE_MAP.ts;
		case 'tsx':
			return FILE_TYPE_MAP.tsx;
		case 'js':
		case 'mjs':
		case 'cjs':
			return FILE_TYPE_MAP.js;
		case 'jsx':
			return FILE_TYPE_MAP.jsx;
		case 'rs':
			return FILE_TYPE_MAP.rs;
		case 'css':
		case 'scss':
		case 'less':
			return FILE_TYPE_MAP.css;
		case 'json':
		case 'jsonc':
		case 'json5':
			return FILE_TYPE_MAP.json;
		case 'md':
		case 'mdx':
		case 'markdown':
			return FILE_TYPE_MAP.md;
		case 'html':
		case 'htm':
			return FILE_TYPE_MAP.html;
		case 'py':
			return FILE_TYPE_MAP.py;
		case 'go':
			return FILE_TYPE_MAP.go;
		case 'sh':
		case 'zsh':
		case 'bash':
			return FILE_TYPE_MAP.sh;
		case 'yml':
		case 'yaml':
			return FILE_TYPE_MAP.yaml;
		case 'toml':
			return FILE_TYPE_MAP.toml;
		case 'png':
		case 'jpg':
		case 'jpeg':
		case 'webp':
		case 'gif':
		case 'svg':
		case 'ico':
			return FILE_TYPE_MAP.image;
		default:
			return FILE_TYPE_MAP.generic;
	}
}

export interface FileTypeIconProps extends BrandIconProps {
	filename: string;
}

/**
 * Antigravity-style colorful micro file-type badge for inline Markdown file pills
 * and context attachment chips.
 */
export function FileTypeIcon({ filename, size = 15, className, ...rest }: FileTypeIconProps) {
	const uid = normalizeSvgId(useId());
	const meta = resolveFileTypeMeta(filename);
	const gradId = `cw-ft-${meta.id}-${uid}`;

	if (meta.kind === 'generic') {
		return (
			<svg
				width={size}
				height={size}
				viewBox="0 0 18 18"
				fill="none"
				xmlns="http://www.w3.org/2000/svg"
				className={clsx(styles.fileTypeIcon, className)}
				aria-hidden={rest['aria-label'] ? undefined : true}
				focusable="false"
				{...rest}
			>
				<path
					d="M4.2 2.25h6.15L14.25 6.15v9.6a1 1 0 0 1-1 1H4.2a1 1 0 0 1-1-1V3.25a1 1 0 0 1 1-1Z"
					fill="hsla(215, 16%, 56%, 0.18)"
					stroke="hsl(215, 14%, 56%)"
					strokeWidth="1.25"
					strokeLinejoin="round"
				/>
				<path
					d="M10.1 2.45v3.45a.5.5 0 0 0 .5.5h3.45"
					stroke="hsl(215, 14%, 56%)"
					strokeWidth="1.25"
					strokeLinecap="round"
					strokeLinejoin="round"
				/>
			</svg>
		);
	}

	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 18 18"
			fill="none"
			xmlns="http://www.w3.org/2000/svg"
			className={clsx(styles.fileTypeIcon, className)}
			aria-hidden={rest['aria-label'] ? undefined : true}
			focusable="false"
			{...rest}
		>
			<defs>
				<linearGradient id={gradId} x1="9" y1="1" x2="9" y2="17" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor={meta.bgTop} />
					<stop offset="100%" stopColor={meta.bgBottom} />
				</linearGradient>
			</defs>
			<rect x="1" y="1" width="16" height="16" rx="4.2" fill={`url(#${gradId})`} />
			<rect
				x="1.45"
				y="1.45"
				width="15.1"
				height="15.1"
				rx="3.75"
				stroke="hsla(0, 0%, 100%, 0.22)"
				strokeWidth="0.9"
			/>
			{meta.kind === 'image' ? (
				<>
					<circle cx="6.2" cy="6.4" r="1.45" fill="hsl(0, 0%, 100%)" />
					<path d="M3.8 13.4L7.2 9.7L9.65 12.1L11.65 10.1L14.2 13.4H3.8Z" fill="hsl(0, 0%, 100%)" />
				</>
			) : (
				<text
					x="9"
					y="9.45"
					textAnchor="middle"
					dominantBaseline="central"
					fill={meta.fg}
					fontSize={meta.fontSize}
					fontWeight="800"
					fontFamily="-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', sans-serif"
					letterSpacing={meta.label.length >= 3 ? '-0.04em' : '-0.02em'}
				>
					{meta.label}
				</text>
			)}
		</svg>
	);
}
