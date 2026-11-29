type IconProps = {
	className?: string;
};

export function LogoMark({ className }: IconProps) {
	return (
		<svg className={className} viewBox="0 0 72 72" aria-hidden="true">
			<defs>
				<linearGradient id="wandGradient" x1="0%" y1="0%" x2="100%" y2="100%">
					<stop offset="0%" stopColor="#77c8ff" />
					<stop offset="100%" stopColor="#8a7dff" />
				</linearGradient>
			</defs>
			<path
				d="M23 49.5 44.2 28.3a5 5 0 0 1 7 7L30 56.5a5 5 0 0 1-7 0 5 5 0 0 1 0-7Z"
				fill="url(#wandGradient)"
			/>
			<path d="M17 17l2.4 6.6L26 26l-6.6 2.4L17 35l-2.4-6.6L8 26l6.6-2.4L17 17Z" fill="#94e4ff" />
			<path d="M53 8l3 8.4L64.4 19 56 22l-3 8.4L50 22l-8.4-3 8.4-2.6L53 8Z" fill="#d4ccff" />
			<path d="M56 38l2 5.6 5.6 2L58 48l-2 5.6L54 48l-5.6-2 5.6-2.4L56 38Z" fill="#9ee6d8" />
		</svg>
	);
}

export function PlusIcon({ className }: IconProps) {
	return (
		<svg className={className} viewBox="0 0 20 20" aria-hidden="true">
			<path
				d="M10 4v12M4 10h12"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.8"
				strokeLinecap="round"
			/>
		</svg>
	);
}

export function HistoryIcon({ className }: IconProps) {
	return (
		<svg className={className} viewBox="0 0 20 20" aria-hidden="true">
			<path
				d="M5 7H2.8v-3M4 7a6.5 6.5 0 1 1-1 6"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.8"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
			<path
				d="M10 6.3V10l2.7 1.8"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.8"
				strokeLinecap="round"
			/>
		</svg>
	);
}

export function SettingsIcon({ className }: IconProps) {
	return (
		<svg className={className} viewBox="0 0 20 20" aria-hidden="true">
			<path
				d="m8.8 2 1.1 0 .6 1.8a6.4 6.4 0 0 1 1.7.7l1.6-.9.8.8-.9 1.6c.3.5.5 1.1.7 1.7l1.8.6v1.1l-1.8.6a6.5 6.5 0 0 1-.7 1.7l.9 1.6-.8.8-1.6-.9c-.5.3-1.1.5-1.7.7l-.6 1.8H8.8l-.6-1.8a6.5 6.5 0 0 1-1.7-.7l-1.6.9-.8-.8.9-1.6a6.5 6.5 0 0 1-.7-1.7L2 10.1V9l1.8-.6c.1-.6.4-1.2.7-1.7l-.9-1.6.8-.8 1.6.9c.5-.3 1.1-.5 1.7-.7L8.8 2Z"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.4"
				strokeLinejoin="round"
			/>
			<circle cx="10" cy="9.5" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.4" />
		</svg>
	);
}

export function ChevronDownIcon({ className }: IconProps) {
	return (
		<svg className={className} viewBox="0 0 20 20" aria-hidden="true">
			<path
				d="m5.5 7.5 4.5 4.7 4.5-4.7"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.8"
				strokeLinecap="round"
			/>
		</svg>
	);
}

export function ContextIcon({ className }: IconProps) {
	return (
		<svg className={className} viewBox="0 0 20 20" aria-hidden="true">
			<rect
				x="3"
				y="4"
				width="14"
				height="12"
				rx="2.5"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.5"
			/>
			<path
				d="M6.3 7.2h7.4M6.3 10h7.4M6.3 12.8h4.8"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.5"
				strokeLinecap="round"
			/>
		</svg>
	);
}

export function FileIcon({ className }: IconProps) {
	return (
		<svg className={className} viewBox="0 0 20 20" aria-hidden="true">
			<path
				d="M6 2.8h5.2l3 3V16a1.8 1.8 0 0 1-1.8 1.8H6A1.8 1.8 0 0 1 4.2 16V4.6A1.8 1.8 0 0 1 6 2.8Z"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.5"
			/>
			<path
				d="M11.2 2.8v3h3"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.5"
				strokeLinecap="round"
			/>
		</svg>
	);
}

export function ImageIcon({ className }: IconProps) {
	return (
		<svg className={className} viewBox="0 0 20 20" aria-hidden="true">
			<rect
				x="3"
				y="4"
				width="14"
				height="12"
				rx="2.5"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.5"
			/>
			<circle cx="7.2" cy="8" r="1.4" fill="none" stroke="currentColor" strokeWidth="1.5" />
			<path
				d="m5 13.5 3.3-3.2 2.3 2.2 1.8-1.7 2.6 2.7"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.5"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function CommandIcon({ className }: IconProps) {
	return (
		<svg className={className} viewBox="0 0 20 20" aria-hidden="true">
			<path
				d="M5.5 8.5a2 2 0 1 1 0-4h1.7v11H5.5a2 2 0 1 1 0-4h9a2 2 0 1 1 0 4h-1.7v-11h1.7a2 2 0 1 1 0 4h-9Z"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.4"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function SendIcon({ className }: IconProps) {
	return (
		<svg className={className} viewBox="0 0 20 20" aria-hidden="true">
			<path
				d="M3 16.4 17 10 3 3.6l1.6 5.1L11 10l-6.4 1.3L3 16.4Z"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.5"
				strokeLinejoin="round"
			/>
		</svg>
	);
}
export function ShieldIcon({ className }: IconProps) {
	return (
		<svg
			className={className}
			viewBox="0 0 20 20"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.5"
			aria-hidden="true"
		>
			<path
				d="M10 2.8 16 5v4.3c0 3.4-2.2 5.9-6 7.9-3.8-2-6-4.5-6-7.9V5l6-2.2Z"
				strokeLinejoin="round"
			/>
			<path d="m7.4 9.8 1.7 1.7 3.5-3.5" strokeLinecap="round" strokeLinejoin="round" />
		</svg>
	);
}

export function SummaryIcon({ className }: IconProps) {
	return (
		<svg
			className={className}
			viewBox="0 0 20 20"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.5"
			aria-hidden="true"
		>
			<path d="M4 5h12M4 10h12M4 15h7" strokeLinecap="round" />
		</svg>
	);
}
