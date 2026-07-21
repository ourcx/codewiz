import React from 'react';
import clsx from 'clsx';

import styles from './style.module.css';

export type TextInputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'onChange'> & {
	onChange?: (value: string, event: React.ChangeEvent<HTMLInputElement>) => void;
};

// 通用表单输入组件。
// 作用：
// 1. 收敛项目里零散的原生 input；
// 2. 统一输入框样式与后续交互扩展点；
// 3. 让设置页等表单只关注值更新，不关心底层 DOM 细节。
export function TextInput({ className, onChange, ...props }: TextInputProps) {
	return (
		<input
			{...props}
			className={clsx(styles.input, className)}
			onChange={(event) => {
				onChange?.(event.target.value, event);
			}}
		/>
	);
}
