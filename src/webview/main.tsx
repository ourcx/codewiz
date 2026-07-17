import React from 'react';
import { createRoot } from 'react-dom/client';

function App() {
	return (
		<div style={styles.page}>
			<div style={styles.card}>
				<p style={styles.badge}>Codewiz</p>
				<h1 style={styles.title}>Hello World</h1>
				<p style={styles.description}>This sidebar is rendered with React inside a VS Code webview.</p>
				<button
					style={styles.button}
					type="button"
					onClick={() => {
						window.alert('Hello from React sidebar');
					}}
				>
					Click Me
				</button>
			</div>
		</div>
	);
}

const styles = {
	page: {
		padding: '16px',
		color: 'var(--vscode-foreground)',
		fontFamily: 'var(--vscode-font-family)',
	},
	card: {
		padding: '16px',
		borderRadius: '12px',
		background: 'var(--vscode-editor-background)',
		border: '1px solid var(--vscode-panel-border)',
		boxShadow: '0 6px 18px rgba(0, 0, 0, 0.08)',
	},
	badge: {
		margin: '0 0 8px',
		fontSize: '12px',
		letterSpacing: '0.08em',
		textTransform: 'uppercase' as const,
		color: 'var(--vscode-descriptionForeground)',
	},
	title: {
		margin: '0 0 8px',
		fontSize: '24px',
		lineHeight: 1.2,
	},
	description: {
		margin: '0 0 16px',
		lineHeight: 1.5,
	},
	button: {
		padding: '8px 14px',
		border: 'none',
		borderRadius: '8px',
		cursor: 'pointer',
		color: 'var(--vscode-button-foreground)',
		background: 'var(--vscode-button-background)',
	},
};

const container = document.getElementById('root');

if (!container) {
	throw new Error('Root container not found');
}

createRoot(container).render(
	<React.StrictMode>
		<App />
	</React.StrictMode>
);