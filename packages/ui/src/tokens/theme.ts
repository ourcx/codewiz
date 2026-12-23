export type ThemeMode = 'dark' | 'light' | 'system' | 'vscode';
export type ResolvedTheme = 'dark' | 'light' | 'vscode';

export interface TerminalThemeTokens {
	background: string;
	foreground: string;
	cursor: string;
	selectionBackground: string;
	black: string;
	brightBlack: string;
	red: string;
	brightRed: string;
	green: string;
	brightGreen: string;
	yellow: string;
	brightYellow: string;
	blue: string;
	brightBlue: string;
	magenta: string;
	brightMagenta: string;
	cyan: string;
	brightCyan: string;
	white: string;
	brightWhite: string;
}

const THEME_STORAGE_KEY = 'codewiz.ui.theme';

export function isThemeMode(value: unknown): value is ThemeMode {
	return value === 'dark' || value === 'light' || value === 'system' || value === 'vscode';
}

export function isVsCodeWebviewHost(): boolean {
	if (typeof window === 'undefined') {
		return false;
	}
	const win = window as unknown as Record<string, unknown>;
	return typeof win.acquireVsCodeApi === 'function';
}

export function getSystemColorScheme(): 'dark' | 'light' {
	if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
		return 'dark';
	}
	return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

export function detectDefaultThemeMode(): ThemeMode {
	if (isVsCodeWebviewHost()) {
		return 'vscode';
	}
	return 'system';
}

export function loadPersistedThemeMode(storageKey = THEME_STORAGE_KEY): ThemeMode | undefined {
	if (typeof window === 'undefined') {
		return undefined;
	}
	try {
		const raw = window.localStorage.getItem(storageKey);
		return isThemeMode(raw) ? raw : undefined;
	} catch {
		return undefined;
	}
}

export function persistThemeMode(mode: ThemeMode, storageKey = THEME_STORAGE_KEY): void {
	if (typeof window === 'undefined') {
		return;
	}
	try {
		window.localStorage.setItem(storageKey, mode);
	} catch {
		// Ignore storage quota or sandboxed iframe errors.
	}
}

export function resolveTheme(mode: ThemeMode): ResolvedTheme {
	if (mode === 'system') {
		return getSystemColorScheme();
	}
	return mode;
}

export function applyTheme(mode: ThemeMode, root?: HTMLElement | null): ResolvedTheme {
	const resolved = resolveTheme(mode);
	const target = root ?? (typeof document !== 'undefined' ? document.documentElement : null);
	if (target) {
		target.dataset.theme = resolved;
		target.dataset.themeMode = mode;
	}
	return resolved;
}

export function subscribeSystemTheme(onChange: (scheme: 'dark' | 'light') => void): () => void {
	if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
		return () => {};
	}
	const media = window.matchMedia('(prefers-color-scheme: light)');
	const listener = (event: MediaQueryListEvent) => {
		onChange(event.matches ? 'light' : 'dark');
	};
	media.addEventListener('change', listener);
	return () => {
		media.removeEventListener('change', listener);
	};
}

function readCssToken(styles: CSSStyleDeclaration, name: string, fallback: string): string {
	const value = styles.getPropertyValue(name).trim();
	return value || fallback;
}

/**
 * Reads computed `--cw-term-*` CSS tokens for xterm / ReadonlyTerminal instances
 * so terminal colors automatically stay synchronized across dark, light, and VS Code themes.
 */
export function readTerminalThemeFromCss(root?: Element | null): TerminalThemeTokens {
	const fallback: TerminalThemeTokens = {
		background: 'hsl(222, 24%, 8%)',
		foreground: 'hsl(218, 16%, 84%)',
		cursor: 'hsl(218, 22%, 90%)',
		selectionBackground: 'hsla(212, 68%, 48%, 0.4)',
		black: 'hsl(222, 24%, 8%)',
		brightBlack: 'hsl(218, 10%, 48%)',
		red: 'hsl(2, 80%, 66%)',
		brightRed: 'hsl(2, 88%, 74%)',
		green: 'hsl(142, 62%, 64%)',
		brightGreen: 'hsl(142, 70%, 76%)',
		yellow: 'hsl(40, 76%, 54%)',
		brightYellow: 'hsl(40, 82%, 64%)',
		blue: 'hsl(212, 92%, 66%)',
		brightBlue: 'hsl(212, 94%, 75%)',
		magenta: 'hsl(268, 86%, 76%)',
		brightMagenta: 'hsl(268, 90%, 84%)',
		cyan: 'hsl(186, 74%, 66%)',
		brightCyan: 'hsl(186, 84%, 78%)',
		white: 'hsl(218, 16%, 84%)',
		brightWhite: 'hsl(218, 28%, 94%)',
	};

	if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
		return fallback;
	}

	const target = root ?? document.documentElement;
	const styles = window.getComputedStyle(target);
	return {
		background: readCssToken(styles, '--cw-term-bg', fallback.background),
		foreground: readCssToken(styles, '--cw-term-fg', fallback.foreground),
		cursor: readCssToken(styles, '--cw-term-cursor', fallback.cursor),
		selectionBackground: readCssToken(styles, '--cw-term-selection', fallback.selectionBackground),
		black: readCssToken(styles, '--cw-term-black', fallback.black),
		brightBlack: readCssToken(styles, '--cw-term-bright-black', fallback.brightBlack),
		red: readCssToken(styles, '--cw-term-red', fallback.red),
		brightRed: readCssToken(styles, '--cw-term-bright-red', fallback.brightRed),
		green: readCssToken(styles, '--cw-term-green', fallback.green),
		brightGreen: readCssToken(styles, '--cw-term-bright-green', fallback.brightGreen),
		yellow: readCssToken(styles, '--cw-term-yellow', fallback.yellow),
		brightYellow: readCssToken(styles, '--cw-term-bright-yellow', fallback.brightYellow),
		blue: readCssToken(styles, '--cw-term-blue', fallback.blue),
		brightBlue: readCssToken(styles, '--cw-term-bright-blue', fallback.brightBlue),
		magenta: readCssToken(styles, '--cw-term-magenta', fallback.magenta),
		brightMagenta: readCssToken(styles, '--cw-term-bright-magenta', fallback.brightMagenta),
		cyan: readCssToken(styles, '--cw-term-cyan', fallback.cyan),
		brightCyan: readCssToken(styles, '--cw-term-bright-cyan', fallback.brightCyan),
		white: readCssToken(styles, '--cw-term-white', fallback.white),
		brightWhite: readCssToken(styles, '--cw-term-bright-white', fallback.brightWhite),
	};
}
