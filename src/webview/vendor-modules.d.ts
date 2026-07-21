declare module 'clsx' {
	export default function clsx(...inputs: Array<string | false | null | undefined>): string;
}

declare module 'react-textarea-autosize' {
	import React from 'react';

	type TextareaAutosizeProps = React.TextareaHTMLAttributes<HTMLTextAreaElement> & {
		minRows?: number;
		maxRows?: number;
	};

	const TextareaAutosize: React.ForwardRefExoticComponent<
		TextareaAutosizeProps & React.RefAttributes<HTMLTextAreaElement>
	>;

	export default TextareaAutosize;
}

interface VSCodeWebviewApi<T> {
	postMessage(message: T): void;
	getState(): unknown;
	setState(state: unknown): void;
}

interface Window {
	acquireVsCodeApi?: <T = unknown>() => VSCodeWebviewApi<T>;
}
