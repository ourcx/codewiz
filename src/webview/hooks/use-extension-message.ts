import React from 'react';

import type { SidebarMessage } from '../types';

export function useExtensionMessage() {
	const [message, setMessage] = React.useState<SidebarMessage | null>(null);

	React.useEffect(() => {
		// 统一在 hook 里接收扩展侧消息，页面组件只消费结果，
		// 这样后续替换消息来源时，不需要改动首页 UI 结构。
		const handleMessage = (event: MessageEvent<SidebarMessage>) => {
			setMessage(event.data);
		};

		window.addEventListener('message', handleMessage);
		return () => {
			window.removeEventListener('message', handleMessage);
		};
	}, []);

	return message;
}