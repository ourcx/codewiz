import React from 'react';
import clsx from 'clsx';

export type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement>;

// 通用按钮组件。
// 作用：
// 1. 收敛 webview 里的原生 button；
// 2. 统一默认 type，避免表单场景误触发 submit；
// 3. 保留 className 扩展能力，兼容不同按钮样式和业务语义。
export function Button({ type = 'button', className, children, ...props }: ButtonProps) {
	return (
		<button type={type} className={clsx(className)} {...props}>
			{children}
		</button>
	);
}
