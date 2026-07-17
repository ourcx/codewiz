import React from 'react';
import { createRoot } from 'react-dom/client';
import type { CSSProperties } from 'react';

type SidebarMessage = {
	type: 'selectedCode' | 'currentFile';
	title: string;
	fileName: string;
	language: string;
	content: string;
};

function App() {
	const [message, setMessage] = React.useState<SidebarMessage | null>(null);

	React.useEffect(() => {
		// 扩展侧会通过 webview.postMessage(...) 把数据推送到页面里，
		// 这里监听浏览器层的 message 事件，并把最新一条消息写入 React 状态。
		// 一旦 setMessage 被调用，下面的组件就会自动重新渲染。
		const handleMessage = (event: MessageEvent<SidebarMessage>) => {
			setMessage(event.data);
		};

		window.addEventListener('message', handleMessage);
		return () => {
			// 组件卸载时移除监听，避免重复注册事件处理器。
			window.removeEventListener('message', handleMessage);
		};
	}, []);

	return (
		<div style={styles.page}>
			<div style={styles.card}>
				<p style={styles.badge}>Codewiz</p>
				<h1 style={styles.title}>{message?.title ?? 'Hello World'}</h1>
				<p style={styles.description}>
					{message ? '已收到来自编辑器的内容。' : '右键编辑器后，把选中代码或当前文件发送到 Codewiz。'}
				</p>
				<div style={styles.meta}>
					<div>{message ? baseName(message.fileName) : '等待内容'}</div>
					<div>{message?.language ?? 'unknown'}</div>
				</div>
				<pre style={styles.codeBlock}>{message?.content ?? '暂无内容'}</pre>
			</div>
		</div>
	);
}

function baseName(fileName: string) {
	// 兼容 macOS/Linux 的 `/` 和 Windows 的 `\` 路径分隔符，
	// 只截取最后一段文件名，避免在侧边栏里展示一整条绝对路径。
	const parts = fileName.split(/[\\/]/);
	return parts[parts.length - 1] || fileName;
}

const styles: Record<string, CSSProperties> = {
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
	meta: {
		display: 'flex',
		justifyContent: 'space-between',
		gap: '12px',
		marginBottom: '12px',
		fontSize: '12px',
		color: 'var(--vscode-descriptionForeground)',
	},
	codeBlock: {
		margin: 0,
		padding: '12px',
		borderRadius: '8px',
		overflow: 'auto',
		whiteSpace: 'pre-wrap',
		wordBreak: 'break-word',
		background: 'var(--vscode-textCodeBlock-background)',
		fontFamily: 'var(--vscode-editor-font-family)',
		fontSize: '12px',
		lineHeight: 1.5,
	},
};

const container = document.getElementById('root');

if (!container) {
	throw new Error('Root container not found');
}

// Webview 宿主 HTML 里会预先放一个 `<div id="root"></div>`，
// React 从这个节点开始接管整个页面。
createRoot(container).render(
	<React.StrictMode>
		<App />
	</React.StrictMode>
);