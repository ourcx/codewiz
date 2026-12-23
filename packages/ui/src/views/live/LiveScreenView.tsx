import React from 'react';
import clsx from 'clsx';
import { Flex, Text } from '@radix-ui/themes';
import { MonitorPlay, OctagonX, Play, Square } from 'lucide-react';
import {
	Badge,
	Button,
	EmptyState,
	SelectField,
	StatusDot,
	Tabs,
	type TabItem,
} from '../../components/index.js';
import {
	decodeBinaryFrameHeader,
	type CodeWizBridge,
	type StreamFrame,
} from '../../bridge/types.js';
import type { SkydiveMode, SkydiveSessionState } from '../../models/workbench.js';
import {
	clampSkydiveFps,
	clampSkydiveQuality,
	normalizePointerCoords,
} from '../../utils/screen-helpers.js';
import styles from './style.module.css';

interface ClickRipple {
	id: number;
	x: number;
	y: number;
}

export interface LiveScreenViewProps {
	session: SkydiveSessionState;
	bridge?: CodeWizBridge;
	onStartSession?: (options: { fps: number; quality: number; mode: SkydiveMode }) => void;
	onStopSession?: (sessionId?: string) => void;
	onChangeMode?: (mode: SkydiveMode) => void;
	onEmergencyStop?: () => void;
	onPointerAction?: (action: Record<string, unknown>) => void;
	onKeyboardAction?: (action: Record<string, unknown>) => void;
	className?: string;
}

const MODE_TABS: readonly TabItem<SkydiveMode>[] = [
	{ id: 'observe', label: '旁观' },
	{ id: 'agent', label: 'AI 控制' },
	{ id: 'human', label: '接管' },
	{ id: 'paused', label: '暂停' },
];

const FPS_OPTIONS = [
	{ value: '2', label: '2 FPS' },
	{ value: '5', label: '5 FPS' },
	{ value: '10', label: '10 FPS' },
	{ value: '15', label: '15 FPS' },
] as const;

const QUALITY_OPTIONS = [
	{ value: '50', label: '流畅' },
	{ value: '70', label: '标准' },
	{ value: '85', label: '高清' },
] as const;

export function LiveScreenView({
	session,
	bridge,
	onStartSession,
	onStopSession,
	onChangeMode,
	onEmergencyStop,
	onPointerAction,
	onKeyboardAction,
	className,
}: LiveScreenViewProps) {
	const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
	const renderingRef = React.useRef(false);
	const pendingFrameRef = React.useRef<ArrayBuffer | null>(null);

	const [fps, setFps] = React.useState(() => clampSkydiveFps(session.fps));
	const [quality, setQuality] = React.useState(() => clampSkydiveQuality(session.quality));
	const [frameSeq, setFrameSeq] = React.useState<number>(0);
	const [frameDims, setFrameDims] = React.useState<{ w: number; h: number } | null>(null);
	const [ripples, setRipples] = React.useState<ClickRipple[]>([]);
	const rippleIdRef = React.useRef(0);

	const renderImagePayload = React.useCallback(async (payload: ArrayBuffer) => {
		const canvas = canvasRef.current;
		if (!canvas) {
			return;
		}
		if (renderingRef.current) {
			pendingFrameRef.current = payload;
			return;
		}
		renderingRef.current = true;
		try {
			const headerBytes = new Uint8Array(payload, 0, Math.min(4, payload.byteLength));
			const isPng =
				headerBytes.length >= 4 &&
				headerBytes[0] === 0x89 &&
				headerBytes[1] === 0x50 &&
				headerBytes[2] === 0x4e &&
				headerBytes[3] === 0x47;
			const blob = new Blob([payload], { type: isPng ? 'image/png' : 'image/jpeg' });
			if (typeof createImageBitmap === 'function') {
				const bitmap = await createImageBitmap(blob);
				if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
					canvas.width = bitmap.width;
					canvas.height = bitmap.height;
					setFrameDims({ w: bitmap.width, h: bitmap.height });
				}
				const ctx = canvas.getContext('2d');
				ctx?.drawImage(bitmap, 0, 0);
				bitmap.close();
			}
		} catch {
			// Ignore malformed or interrupted frames.
		} finally {
			renderingRef.current = false;
			const next = pendingFrameRef.current;
			if (next) {
				pendingFrameRef.current = null;
				void renderImagePayload(next);
			}
		}
	}, []);

	React.useEffect(() => {
		if (!bridge) {
			return undefined;
		}
		return bridge.subscribeStream('live-screen', (frame: StreamFrame) => {
			if (frame.kind !== 'binary') {
				return;
			}
			const decoded = frame.header ? frame : decodeBinaryFrameHeader(frame.raw);
			if (decoded.header) {
				setFrameSeq(decoded.header.seq);
			}
			void renderImagePayload(decoded.payload);
		});
	}, [bridge, renderImagePayload]);

	const spawnRipple = (x: number, y: number) => {
		const id = ++rippleIdRef.current;
		setRipples((prev) => [...prev.slice(-6), { id, x, y }]);
		setTimeout(() => {
			setRipples((prev) => prev.filter((item) => item.id !== id));
		}, 540);
	};

	const emitPointer = (
		kind: 'click' | 'move' | 'scroll',
		event: React.MouseEvent | React.WheelEvent,
	) => {
		const canvas = canvasRef.current;
		if (!canvas) {
			return;
		}
		if (kind === 'click' && session.mode === 'agent') {
			onChangeMode?.('human');
		}
		if (session.mode === 'observe' || session.mode === 'paused') {
			return;
		}
		const rect = canvas.getBoundingClientRect();
		const { x, y } = normalizePointerCoords(event.clientX, event.clientY, rect);
		if (kind === 'click') {
			spawnRipple(x, y);
			onPointerAction?.({
				source: 'human',
				kind: 'click',
				x,
				y,
				button: (event as React.MouseEvent).button === 2 ? 'right' : 'left',
			});
		} else if (kind === 'scroll') {
			const wheel = event as React.WheelEvent;
			onPointerAction?.({
				source: 'human',
				kind: 'scroll',
				x,
				y,
				dx: Math.round(wheel.deltaX),
				dy: Math.round(wheel.deltaY),
			});
		}
	};

	const handleKeyDown = (event: React.KeyboardEvent<HTMLCanvasElement>) => {
		if (session.mode !== 'human') {
			return;
		}
		event.preventDefault();
		const modifiers: string[] = [];
		if (event.metaKey) modifiers.push('meta');
		if (event.ctrlKey) modifiers.push('ctrl');
		if (event.altKey) modifiers.push('alt');
		if (event.shiftKey) modifiers.push('shift');
		onKeyboardAction?.({
			source: 'human',
			kind: modifiers.length > 0 ? 'hotkey' : 'press',
			key: event.key,
			modifiers,
		});
	};

	const interactive = session.mode === 'human' || session.mode === 'agent';

	return (
		<section className={clsx(styles.root, className)} aria-label="Skydive 实时画面与控制">
			<header className={styles.toolbar}>
				<Flex align="center" gap="3" wrap="wrap">
					<StatusDot
						status={session.active ? (session.mode === 'paused' ? 'warning' : 'running') : 'idle'}
						label={session.active ? '推流中' : '未推流'}
					/>
					{session.active ? (
						<Tabs
							variant="segmented"
							ariaLabel="控制模式"
							items={MODE_TABS}
							value={session.mode}
							onChange={(mode) => onChangeMode?.(mode)}
						/>
					) : null}
				</Flex>

				<Flex align="center" gap="2" wrap="wrap">
					<SelectField
						size="1"
						variant="ghost"
						value={String(fps)}
						options={FPS_OPTIONS}
						onChange={(v) => setFps(clampSkydiveFps(Number(v)))}
					/>
					<SelectField
						size="1"
						variant="ghost"
						value={String(quality)}
						options={QUALITY_OPTIONS}
						onChange={(v) => setQuality(clampSkydiveQuality(Number(v)))}
					/>
					{session.active ? (
						<>
							<Button
								size="sm"
								variant="secondary"
								iconLeft={<Square size={11} />}
								onClick={() => onStopSession?.(session.sessionId)}
							>
								停止
							</Button>
							<Button
								size="sm"
								variant="danger"
								iconLeft={<OctagonX size={13} />}
								onClick={() => onEmergencyStop?.()}
							>
								急停
							</Button>
						</>
					) : (
						<Button
							size="sm"
							variant="primary"
							iconLeft={<Play size={12} />}
							onClick={() => onStartSession?.({ fps, quality, mode: session.mode })}
						>
							启动画面流
						</Button>
					)}
				</Flex>
			</header>

			<div className={clsx(styles.stage, interactive && styles.stageInteractive)}>
				{!session.active && frameSeq === 0 ? (
					<EmptyState
						icon={<MonitorPlay size={18} strokeWidth={1.7} />}
						title="实时控屏未启动"
						description="开启后可实时观测桌面画面、AI 操作落点，点击画面即可随时接管键鼠。"
						action={
							<Button
								size="sm"
								variant="primary"
								iconLeft={<Play size={12} />}
								onClick={() => onStartSession?.({ fps, quality, mode: 'observe' })}
							>
								启动画面流
							</Button>
						}
					/>
				) : (
					<div className={styles.canvasWrap}>
						<canvas
							ref={canvasRef}
							tabIndex={0}
							width={1280}
							height={720}
							className={styles.canvas}
							aria-label="Skydive 实时屏幕画面"
							onClick={(event) => emitPointer('click', event)}
							onWheel={(event) => emitPointer('scroll', event)}
							onKeyDown={handleKeyDown}
						/>
						<svg
							className={styles.overlaySvg}
							viewBox="0 0 100 100"
							preserveAspectRatio="none"
							aria-hidden="true"
						>
							{session.overlays.map((box, index) => {
								const cls =
									box.tone === 'danger'
										? styles.overlayBoxDanger
										: box.tone === 'warning'
											? styles.overlayBoxWarning
											: box.tone === 'success'
												? styles.overlayBoxSuccess
												: styles.overlayBoxAccent;
								return (
									<g key={box.id ?? index}>
										<rect
											x={box.x * 100}
											y={box.y * 100}
											width={box.w * 100}
											height={box.h * 100}
											className={cls}
										/>
										{box.label ? (
											<text
												x={box.x * 100 + 0.6}
												y={Math.max(2.5, box.y * 100 - 0.8)}
												className={styles.overlayLabel}
											>
												{box.label}
											</text>
										) : null}
									</g>
								);
							})}
							{session.cursor ? (
								<circle
									cx={session.cursor.x * 100}
									cy={session.cursor.y * 100}
									r={1.1}
									className={styles.cursorDot}
								/>
							) : null}
							{ripples.map((ripple) => (
								<circle
									key={ripple.id}
									cx={ripple.x * 100}
									cy={ripple.y * 100}
									className={styles.ripple}
								/>
							))}
						</svg>
					</div>
				)}
			</div>

			{session.active ? (
				<footer className={styles.statusBar}>
					<Flex align="center" gap="2">
						<Badge tone="info" size="sm">
							{session.mode}
						</Badge>
						<Text size="1" color="gray" style={{ fontFamily: 'var(--cw-font-mono)' }}>
							#{frameSeq}
							{frameDims ? ` · ${frameDims.w}×${frameDims.h}` : ''}
						</Text>
					</Flex>
					<Text size="1" color="gray">
						点击画面可瞬间人工抢占接管
					</Text>
				</footer>
			) : null}
		</section>
	);
}
