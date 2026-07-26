import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import clsx from 'clsx';
import React, { useEffect, useMemo, useRef, useState } from 'react';

import '@xterm/xterm/css/xterm.css';
import type { ToolExecutionState } from '../../../shared/webview';
import { Button } from '../Button';
import styles from './style.module.css';

export interface ReadonlyTerminalProps {
	execution: ToolExecutionState;
	className?: string;
	style?: React.CSSProperties;
}

const ANSI = {
	reset: '\x1b[0m',
	resetTerminal: '\x1bc',
	bold: '\x1b[1m',
	dim: '\x1b[2m',
	gray: '\x1b[90m',
	blueBright: '\x1b[94m',
	cyan: '\x1b[36m',
	green: '\x1b[32m',
};

function line(content = '') {
	return `${content}\r\n`;
}

function metadata(key: string, value: string) {
	return line(`${ANSI.gray}${key}: ${value}${ANSI.reset}`);
}

function section(label: 'INPUT' | 'OUTPUT') {
	const color = label === 'INPUT' ? ANSI.blueBright : ANSI.gray;
	return line(`${color}${ANSI.bold}── ${label} ──${ANSI.reset}`);
}

function parseArgsPreview(argsPreview: string): Record<string, unknown> | undefined {
	try {
		const parsed = JSON.parse(argsPreview) as unknown;
		return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function formatValue(value: unknown) {
	return typeof value === 'string' ? value : JSON.stringify(value);
}

function formatExecutionInput(execution: ToolExecutionState) {
	const args = parseArgsPreview(execution.argsPreview);
	const terminalResult =
		execution.resultView?.type === 'terminal' ? execution.resultView : undefined;
	const command =
		typeof args?.command === 'string' ? args.command : args ? '' : (terminalResult?.command ?? '');
	const cwd = typeof args?.cwd === 'string' ? args.cwd : args ? '' : (terminalResult?.cwd ?? '');
	const extraArgs = args
		? Object.entries(args).filter(([key]) => key !== 'command' && key !== 'cwd')
		: [];

	return [
		section('INPUT'),
		cwd ? metadata('cwd', cwd) : '',
		command
			? line(`${ANSI.green}$${ANSI.reset} ${ANSI.bold}${ANSI.cyan}${command}${ANSI.reset}`)
			: line(execution.argsPreview),
		...extraArgs.map(([key, value]) => metadata(key, formatValue(value))),
	].join('');
}

function formatNonTerminalResult(execution: ToolExecutionState) {
	if (
		execution.status === 'pending_approval' ||
		execution.status === 'running' ||
		!execution.resultView ||
		execution.resultView.type === 'terminal'
	) {
		return '';
	}

	const result =
		execution.resultView.type === 'text' ? execution.resultView.text : execution.resultView.json;
	return result;
}

function formatExecutionText(execution: ToolExecutionState) {
	const output = execution.liveOutput ?? '';
	const finalOutput = formatNonTerminalResult(execution);
	const outputSeparator = finalOutput && output && !/[\r\n]$/.test(output) ? '\r\n' : '';
	const combinedOutput = `${output}${outputSeparator}${finalOutput}`;
	const outputHeader = combinedOutput ? `${line()}${section('OUTPUT')}` : '';
	return `${formatExecutionInput(execution)}${outputHeader}${combinedOutput}`;
}

export const ReadonlyTerminal: React.FC<ReadonlyTerminalProps> = ({
	execution,
	className,
	style,
}) => {
	const containerRef = useRef<HTMLDivElement | null>(null);
	const terminalRef = useRef<Terminal | null>(null);
	const fitAddonRef = useRef<FitAddon | null>(null);
	const renderedTextRef = useRef('');
	const [expanded, setExpanded] = useState(false);

	const terminalText = useMemo(() => formatExecutionText(execution), [execution]);
	const commandPreview = useMemo(() => {
		const args = parseArgsPreview(execution.argsPreview);
		return typeof args?.command === 'string' ? args.command : execution.toolName;
	}, [execution.argsPreview, execution.toolName]);

	useEffect(() => {
		if (!expanded || !containerRef.current) return;

		const terminal = new Terminal({
			convertEol: true,
			cursorBlink: false,
			disableStdin: true,
			fontFamily: 'Menlo, Monaco, Consolas, "Courier New", monospace',
			fontSize: 13,
			lineHeight: 1.45,
			theme: {
				background: '#0f1117',
				foreground: '#d6d6d6',
				cursor: '#d6d6d6',
				selectionBackground: '#264f78',
				black: '#0f1117',
				brightBlack: '#6e7681',
				red: '#f47067',
				brightRed: '#ff7b72',
				green: '#7ee787',
				brightGreen: '#aff5b4',
				yellow: '#d29922',
				brightYellow: '#e3b341',
				blue: '#58a6ff',
				brightBlue: '#79c0ff',
				magenta: '#bc8cff',
				brightMagenta: '#d2a8ff',
				cyan: '#76e3ea',
				brightCyan: '#a5f3fc',
				white: '#d6d6d6',
				brightWhite: '#f0f6fc',
			},
		});

		const fitAddon = new FitAddon();
		terminal.loadAddon(fitAddon);
		terminal.open(containerRef.current);
		terminal.write(terminalText);
		renderedTextRef.current = terminalText;
		terminalRef.current = terminal;
		fitAddonRef.current = fitAddon;
		requestAnimationFrame(() => fitAddon.fit());

		return () => {
			terminal.dispose();
			if (terminalRef.current === terminal) {
				terminalRef.current = null;
				fitAddonRef.current = null;
				renderedTextRef.current = '';
			}
		};
	}, [expanded]);

	useEffect(() => {
		const terminal = terminalRef.current;
		if (!terminal || terminalText === renderedTextRef.current) return;

		if (terminalText.startsWith(renderedTextRef.current)) {
			terminal.write(terminalText.slice(renderedTextRef.current.length));
		} else {
			terminal.write(`${ANSI.resetTerminal}${terminalText}`);
		}
		renderedTextRef.current = terminalText;
		requestAnimationFrame(() => fitAddonRef.current?.fit());
	}, [terminalText]);

	useEffect(() => {
		if (!expanded) return;
		const container = containerRef.current;
		if (!container) return;
		const resizeObserver = new ResizeObserver(() =>
			requestAnimationFrame(() => fitAddonRef.current?.fit()),
		);
		resizeObserver.observe(container);
		return () => resizeObserver.disconnect();
	}, [expanded]);

	return (
		<div className={clsx(styles.root, className)} style={style}>
			<Button
				className={styles.toggle}
				aria-expanded={expanded}
				onClick={() => {
					setExpanded((current) => !current);
				}}
			>
				<span className={styles.chevron} aria-hidden="true">
					{expanded ? '▾' : '▸'}
				</span>
				<span className={styles.title}>终端</span>
				<span className={styles.commandPreview}>{commandPreview}</span>
			</Button>
			{expanded ? (
				<div className={styles.content}>
					<div ref={containerRef} className={styles.terminal} />
				</div>
			) : null}
		</div>
	);
};

export default ReadonlyTerminal;
