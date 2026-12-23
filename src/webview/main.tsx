import React from 'react';
import { createRoot } from 'react-dom/client';
import '../../packages/ui/src/tokens/index.css';

import { HomePage } from './home';

document.documentElement.dataset.theme = 'vscode';

type ErrorBoundaryState = {
	error: Error | null;
};

// Webview 运行时一旦抛错，直接在页面内展示出来，避免用户只能看到白屏。
class AppErrorBoundary extends React.Component<React.PropsWithChildren, ErrorBoundaryState> {
	state: ErrorBoundaryState = {
		error: null,
	};

	static getDerivedStateFromError(error: Error): ErrorBoundaryState {
		return { error };
	}

	componentDidCatch(error: Error) {
		console.error('[codeWiz webview] render failed', error);
	}

	render() {
		if (this.state.error) {
			return (
				<div
					style={{
						padding: '10x',
						color: 'var(--vscode-editor-foreground)',
						background: 'var(--vscode-editor-background)',
						fontFamily: 'var(--vscode-font-family)',
						whiteSpace: 'pre-wrap',
					}}
				>
					<strong>codeWiz 页面渲染失败</strong>
					<div style={{ marginTop: '12px' }}>{this.state.error.message}</div>
					{this.state.error.stack ? (
						<pre style={{ marginTop: '12px', overflow: 'auto' }}>{this.state.error.stack}</pre>
					) : null}
				</div>
			);
		}

		return this.props.children;
	}
}

const container = document.getElementById('root');

if (!container) {
	throw new Error('Root container not found');
}

// 入口文件只负责挂载 React，具体页面结构都收拢到 HomePage，
// 避免 main.tsx 变成“把所有页面逻辑都堆在一起”的文件。
createRoot(container).render(
	<React.StrictMode>
		<AppErrorBoundary>
			<HomePage />
		</AppErrorBoundary>
	</React.StrictMode>,
);
