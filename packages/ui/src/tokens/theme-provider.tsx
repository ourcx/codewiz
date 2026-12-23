import React from 'react';
import { Theme } from '@radix-ui/themes';
import {
	applyTheme,
	detectDefaultThemeMode,
	loadPersistedThemeMode,
	persistThemeMode,
	resolveTheme,
	subscribeSystemTheme,
	type ResolvedTheme,
	type ThemeMode,
} from './theme.js';

export interface ThemeContextValue {
	mode: ThemeMode;
	resolved: ResolvedTheme;
	setMode: (mode: ThemeMode) => void;
}

const ThemeContext = React.createContext<ThemeContextValue | null>(null);

export interface ThemeProviderProps {
	defaultMode?: ThemeMode;
	persist?: boolean;
	storageKey?: string;
	children: React.ReactNode;
}

export function ThemeProvider({
	defaultMode,
	persist = true,
	storageKey,
	children,
}: ThemeProviderProps) {
	const [mode, setModeState] = React.useState<ThemeMode>(() => {
		if (persist) {
			const stored = loadPersistedThemeMode(storageKey);
			if (stored) {
				return stored;
			}
		}
		return defaultMode ?? detectDefaultThemeMode();
	});

	const [resolved, setResolved] = React.useState<ResolvedTheme>(() => resolveTheme(mode));

	React.useEffect(() => {
		const nextResolved = applyTheme(mode);
		setResolved(nextResolved);
		if (persist) {
			persistThemeMode(mode, storageKey);
		}
		if (mode !== 'system') {
			return undefined;
		}
		return subscribeSystemTheme(() => {
			setResolved(applyTheme('system'));
		});
	}, [mode, persist, storageKey]);

	const setMode = React.useCallback((next: ThemeMode) => {
		setModeState(next);
	}, []);

	const value = React.useMemo<ThemeContextValue>(
		() => ({ mode, resolved, setMode }),
		[mode, resolved, setMode],
	);

	const radixAppearance: 'light' | 'dark' = resolved === 'light' ? 'light' : 'dark';

	return (
		<ThemeContext.Provider value={value}>
			<Theme
				appearance={radixAppearance}
				accentColor="blue"
				grayColor="gray"
				radius="medium"
				panelBackground="solid"
				scaling="95%"
				hasBackground={false}
				style={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}
			>
				{children}
			</Theme>
		</ThemeContext.Provider>
	);
}

export function useTheme(): ThemeContextValue {
	const ctx = React.useContext(ThemeContext);
	if (!ctx) {
		throw new Error('useTheme must be used within a ThemeProvider.');
	}
	return ctx;
}
