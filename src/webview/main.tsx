import React from 'react';
import { createRoot } from 'react-dom/client';

import { HomePage } from './home';

const container = document.getElementById('root');

if (!container) {
	throw new Error('Root container not found');
}

// 入口文件只负责挂载 React，具体页面结构都收拢到 HomePage，
// 避免 main.tsx 变成“把所有页面逻辑都堆在一起”的文件。
createRoot(container).render(
	<React.StrictMode>
		<HomePage />
	</React.StrictMode>
);