import '@codewiz/ui/tokens';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { BridgeProvider, TauriBridge, ThemeProvider } from '@codewiz/ui';
import { DesktopShell } from './DesktopShell';

const bridge = new TauriBridge();

const rootElement = document.getElementById('root');
if (!rootElement) {
	throw new Error('CodeWiz Desktop root container (#root) not found.');
}

createRoot(rootElement).render(
	<React.StrictMode>
		<ThemeProvider defaultMode="system">
			<BridgeProvider bridge={bridge}>
				<DesktopShell />
			</BridgeProvider>
		</ThemeProvider>
	</React.StrictMode>,
);
