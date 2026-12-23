import React from 'react';
import { BridgeProvider } from '../bridge/react.js';
import { createAutoBridge, type AutoBridgeOptions } from '../bridge/index.js';
import type { CodeWizBridge, LayoutMode } from '../bridge/types.js';
import { ThemeProvider } from '../tokens/theme-provider.js';
import type { ThemeMode } from '../tokens/theme.js';
import { AppShell, type NavSection } from './AppShell.js';

export interface CodeWizAppProps {
	bridge?: CodeWizBridge;
	autoBridgeOptions?: AutoBridgeOptions;
	autoConnect?: boolean;
	layoutMode?: LayoutMode | 'auto';
	initialSection?: NavSection;
	defaultTheme?: ThemeMode;
	persistTheme?: boolean;
	className?: string;
}

/**
 * Top-level unified entry point for Tauri desktop, Web/PWA, and VS Code webview hosts.
 * Composes ThemeProvider + BridgeProvider + adaptive AppShell.
 */
export function CodeWizApp({
	bridge,
	autoBridgeOptions,
	autoConnect = true,
	layoutMode = 'auto',
	initialSection = 'swarm',
	defaultTheme,
	persistTheme = true,
	className,
}: CodeWizAppProps) {
	const resolvedBridge = React.useMemo(
		() => bridge ?? createAutoBridge(autoBridgeOptions),
		[bridge, autoBridgeOptions],
	);

	return (
		<ThemeProvider defaultMode={defaultTheme} persist={persistTheme}>
			<BridgeProvider bridge={resolvedBridge} autoConnect={autoConnect}>
				<AppShell layoutMode={layoutMode} initialSection={initialSection} className={className} />
			</BridgeProvider>
		</ThemeProvider>
	);
}
