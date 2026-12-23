import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';

import type { DesktopDriver, ScreenCaptureResult } from '../computer/driver.js';
import {
	encodeSkydiveFrame,
	SKYDIVE_FRAME_FLAGS,
	type SkydiveActionMessage,
	type SkydiveControlMessage,
	type SkydiveMode,
	type SkydiveOverlayBox,
	type SkydiveOverlayState,
} from './protocol.js';

export interface SkydiveSessionOptions {
	sessionId?: string;
	displayId?: string;
	/** Target active capture rate in frames per second (clamped to 2..15). */
	fps?: number;
	/** Idle capture rate when screen is static (default 0.5 fps). */
	idleFps?: number;
	/** JPEG quality (50..80 recommended). */
	quality?: number;
	/** Max captured frame width in pixels (default 1280). */
	maxWidth?: number;
	/** Initial control mode (default 'agent'). */
	mode?: SkydiveMode;
	audio?: boolean;
	/** Byte-diff ratio below which a frame is considered static (default 0.015). */
	staticThreshold?: number;
	/** How long to remain at activeFps after last motion or input action (default 2000ms). */
	activeHoldMs?: number;
	/** Enable single-flight ACK backpressure dropping stale unacked frames (default false unless consumer enables). */
	requireAck?: boolean;
	/** Auto-start capture loop upon construction / start(). */
	autoStart?: boolean;
}

export interface SkydiveCapturedFrame {
	seq: number;
	tsMs: number;
	buffer: Buffer;
	mimeType: 'image/jpeg' | 'image/png';
	width: number;
	height: number;
	logicalWidth: number;
	logicalHeight: number;
	scaleFactor: number;
	displayId: string;
	changeRatio: number;
	staticFrame: boolean;
	encodedFrame: Uint8Array;
}

export interface SkydiveActionExecutionResult {
	ok: boolean;
	seq: number;
	source: 'agent' | 'human';
	kind: SkydiveActionMessage['kind'];
	mode: SkydiveMode;
	preemptedAgentActions?: number;
	error?: string;
	detail?: unknown;
}

export interface SkydiveSessionSnapshot {
	sessionId: string;
	displayId?: string;
	running: boolean;
	mode: SkydiveMode;
	activeFps: number;
	idleFps: number;
	currentFps: number;
	isIdle: boolean;
	frameSeq: number;
	emittedFrames: number;
	droppedFrames: number;
	skippedStaticFrames: number;
	queuedAgentActions: number;
	overlay: SkydiveOverlayState | null;
	lastFrameAt?: number;
	emergencyStoppedAt?: number;
}

interface QueuedAgentAction {
	action: SkydiveActionMessage;
	resolve: (result: SkydiveActionExecutionResult) => void;
}

/**
 * Fast sampled frame-difference estimator returning a change ratio in [0..1].
 * Works on raw JPEG/PNG buffers without full image decoding.
 */
export function computeFrameChangeRatio(
	prev: Uint8Array | undefined,
	next: Uint8Array,
	sampleCount = 512,
): number {
	if (!prev || prev.byteLength === 0 || next.byteLength === 0) {
		return 1;
	}
	const maxLen = Math.max(prev.byteLength, next.byteLength);
	const minLen = Math.min(prev.byteLength, next.byteLength);
	const lenDiffRatio = (maxLen - minLen) / maxLen;
	if (lenDiffRatio > 0.25) {
		return Math.min(1, lenDiffRatio);
	}

	const stride = Math.max(1, Math.floor(minLen / Math.max(1, sampleCount)));
	let checked = 0;
	let changed = 0;
	for (let i = 0; i < minLen; i += stride) {
		checked++;
		if (Math.abs(prev[i] - next[i]) > 6) {
			changed++;
		}
	}
	if (checked === 0) {
		return 0;
	}
	return Math.min(1, Math.max(lenDiffRatio, changed / checked));
}

function clamp(n: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, n));
}

/**
 * Continuous realtime desktop control session (inspired by Opensky / Freefall):
 * - Continuous frame capture with adaptive FPS (0.5fps idle -> up to 15fps active)
 * - Single-flight ACK backpressure that drops stale frames instead of queueing latency
 * - Overlay annotation boxes/cursor projection
 * - Human-first preemption and immediate Emergency Stop Kill Switch
 */
export class SkydiveSession extends EventEmitter {
	public readonly sessionId: string;
	public readonly displayId?: string;
	public readonly activeFps: number;
	public readonly idleFps: number;
	public readonly quality: number;
	public readonly maxWidth: number;
	public readonly audioEnabled: boolean;

	private readonly staticThreshold: number;
	private readonly activeHoldMs: number;
	private requireAck: boolean;

	private mode: SkydiveMode;
	private running = false;
	private captureTimer?: ReturnType<typeof setTimeout>;
	private capturing = false;

	private frameSeq = 0;
	private actionSeq = 0;
	private emittedFrames = 0;
	private droppedFrames = 0;
	private skippedStaticFrames = 0;

	private lastActivityAt = Date.now();
	private lastFrameAt?: number;
	private lastCaptureBuffer?: Uint8Array;
	private latestFrame?: SkydiveCapturedFrame;

	// Single-flight backpressure state
	private awaitingAckSeq: number | null = null;
	private pendingFrame?: SkydiveCapturedFrame;

	// Overlay state
	private overlay: SkydiveOverlayState | null = null;

	// Human-first preemption & agent action queue
	private readonly agentQueue: QueuedAgentAction[] = [];
	private drainingAgentQueue = false;
	private agentAbortController: AbortController | null = null;
	private emergencyStoppedAt?: number;

	constructor(
		private readonly driver: DesktopDriver,
		options: SkydiveSessionOptions = {},
	) {
		super();
		this.sessionId =
			options.sessionId ?? `sky_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
		this.displayId = options.displayId;
		this.activeFps = clamp(options.fps ?? 10, 2, 15);
		this.idleFps = clamp(options.idleFps ?? 0.5, 0.1, 2);
		this.quality = clamp(options.quality ?? 70, 20, 95);
		this.maxWidth = Math.max(320, Math.round(options.maxWidth ?? 1280));
		this.mode = options.mode ?? 'agent';
		this.audioEnabled = Boolean(options.audio);
		this.staticThreshold = options.staticThreshold ?? 0.015;
		this.activeHoldMs = options.activeHoldMs ?? 2_000;
		this.requireAck = options.requireAck ?? false;
	}

	getMode(): SkydiveMode {
		return this.mode;
	}

	isRunning(): boolean {
		return this.running;
	}

	isIdle(now = Date.now()): boolean {
		return now - this.lastActivityAt >= this.activeHoldMs;
	}

	getCurrentFps(now = Date.now()): number {
		return this.isIdle(now) ? this.idleFps : this.activeFps;
	}

	setRequireAck(enabled: boolean): void {
		this.requireAck = enabled;
		if (!enabled) {
			this.awaitingAckSeq = null;
			if (this.pendingFrame) {
				const frame = this.pendingFrame;
				this.pendingFrame = undefined;
				this.dispatchFrameToSubscribers(frame);
			}
		}
	}

	getOverlay(now = Date.now()): SkydiveOverlayState | null {
		if (!this.overlay) {
			return null;
		}
		if (this.overlay.expiresAt !== undefined && now > this.overlay.expiresAt) {
			this.overlay = null;
			return null;
		}
		return this.overlay;
	}

	setOverlay(input: {
		boxes?: SkydiveOverlayBox[];
		cursor?: { x: number; y: number };
		ttlMs?: number;
	}): SkydiveOverlayState {
		const now = Date.now();
		this.overlay = {
			boxes: input.boxes ?? [],
			cursor: input.cursor,
			updatedAt: now,
			expiresAt: input.ttlMs && input.ttlMs > 0 ? now + input.ttlMs : undefined,
		};
		this.emit('overlay', this.overlay);
		return this.overlay;
	}

	clearOverlay(): void {
		if (this.overlay !== null) {
			this.overlay = null;
			this.emit('overlay', null);
		}
	}

	getLatestFrame(): SkydiveCapturedFrame | undefined {
		return this.latestFrame;
	}

	getSnapshot(): SkydiveSessionSnapshot {
		const now = Date.now();
		return {
			sessionId: this.sessionId,
			displayId: this.displayId,
			running: this.running,
			mode: this.mode,
			activeFps: this.activeFps,
			idleFps: this.idleFps,
			currentFps: this.getCurrentFps(now),
			isIdle: this.isIdle(now),
			frameSeq: this.frameSeq,
			emittedFrames: this.emittedFrames,
			droppedFrames: this.droppedFrames,
			skippedStaticFrames: this.skippedStaticFrames,
			queuedAgentActions: this.agentQueue.length,
			overlay: this.getOverlay(now),
			lastFrameAt: this.lastFrameAt,
			emergencyStoppedAt: this.emergencyStoppedAt,
		};
	}

	start(): void {
		if (this.running) {
			return;
		}
		this.running = true;
		this.lastActivityAt = Date.now();
		this.emit('started', this.getSnapshot());
		this.scheduleNextCapture(0);
	}

	stop(reason = 'stopped'): void {
		if (!this.running) {
			return;
		}
		this.running = false;
		if (this.captureTimer) {
			clearTimeout(this.captureTimer);
			this.captureTimer = undefined;
		}
		this.flushAgentQueue(`Session stopped (${reason})`);
		this.agentAbortController?.abort();
		this.agentAbortController = null;
		this.awaitingAckSeq = null;
		this.pendingFrame = undefined;
		this.emit('stopped', { sessionId: this.sessionId, reason });
	}

	/**
	 * Changes control mode. Switching away from 'agent' immediately clears queued agent actions.
	 */
	setMode(nextMode: SkydiveMode, reason?: string): SkydiveMode {
		const prevMode = this.mode;
		this.mode = nextMode;
		let flushed = 0;
		if (nextMode !== 'agent') {
			flushed = this.flushAgentQueue(
				`Agent action cancelled due to mode switch to "${nextMode}"${reason ? ` (${reason})` : ''}`,
			);
			this.agentAbortController?.abort();
			this.agentAbortController = null;
		}
		if (prevMode !== nextMode || flushed > 0) {
			this.emit('mode', {
				sessionId: this.sessionId,
				previousMode: prevMode,
				mode: nextMode,
				reason,
				flushedAgentActions: flushed,
			});
		}
		return this.mode;
	}

	/**
	 * Hardware / API Kill Switch:
	 * Immediately switches mode to 'paused' (or 'human'), aborts active agent actions,
	 * flushes all queued agent actions, and clears AI overlays.
	 */
	emergencyStop(
		reason = 'emergency_stop',
		targetMode: 'paused' | 'human' = 'paused',
	): { mode: SkydiveMode; clearedAgentActions: number; stoppedAt: number } {
		const prevMode = this.mode;
		const now = Date.now();
		this.emergencyStoppedAt = now;
		this.mode = targetMode;

		this.agentAbortController?.abort();
		this.agentAbortController = null;

		const clearedAgentActions = this.flushAgentQueue(`Emergency stop: ${reason}`);
		this.clearOverlay();

		this.emit('mode', {
			sessionId: this.sessionId,
			previousMode: prevMode,
			mode: targetMode,
			reason,
			flushedAgentActions: clearedAgentActions,
		});
		this.emit('emergency_stop', {
			sessionId: this.sessionId,
			mode: targetMode,
			reason,
			clearedAgentActions,
			stoppedAt: now,
		});

		return { mode: targetMode, clearedAgentActions, stoppedAt: now };
	}

	/**
	 * Client ACK for single-flight backpressure. Immediately sends the newest buffered frame if one arrived while in-flight.
	 */
	ackFrame(seq: number): void {
		if (this.awaitingAckSeq !== null && seq >= this.awaitingAckSeq) {
			this.awaitingAckSeq = null;
			if (this.pendingFrame) {
				const next = this.pendingFrame;
				this.pendingFrame = undefined;
				this.dispatchFrameToSubscribers(next);
			}
		}
	}

	private scheduleNextCapture(delayMs?: number): void {
		if (!this.running) {
			return;
		}
		const waitMs =
			delayMs !== undefined ? delayMs : Math.max(16, Math.round(1000 / this.getCurrentFps()));
		this.captureTimer = setTimeout(() => {
			void this.captureTick();
		}, waitMs);
		this.captureTimer.unref?.();
	}

	private async captureTick(): Promise<void> {
		if (!this.running) {
			return;
		}
		try {
			await this.captureOnce();
		} catch (err) {
			this.emit('error', err instanceof Error ? err : new Error(String(err)));
		} finally {
			if (this.running) {
				this.scheduleNextCapture();
			}
		}
	}

	/**
	 * Performs a single frame capture, evaluates frame-diff motion/idle adaptation,
	 * encodes the 16-byte Skydive binary frame, and applies single-flight backpressure.
	 */
	async captureOnce(now = Date.now()): Promise<SkydiveCapturedFrame | undefined> {
		if (this.capturing) {
			return this.latestFrame;
		}
		this.capturing = true;
		try {
			const capture: ScreenCaptureResult = await this.driver.captureScreen({
				displayId: this.displayId,
				maxWidth: this.maxWidth,
				format: 'jpeg',
				quality: this.quality,
			});

			const changeRatio = computeFrameChangeRatio(this.lastCaptureBuffer, capture.buffer);
			const isStatic = this.lastCaptureBuffer !== undefined && changeRatio < this.staticThreshold;

			if (!isStatic) {
				this.lastActivityAt = now;
			} else {
				this.skippedStaticFrames++;
			}

			this.lastCaptureBuffer = capture.buffer;
			this.lastFrameAt = now;
			const seq = ++this.frameSeq;

			const codecFlag =
				capture.mimeType === 'image/png' ? SKYDIVE_FRAME_FLAGS.PNG : SKYDIVE_FRAME_FLAGS.JPEG;
			const flags =
				SKYDIVE_FRAME_FLAGS.KEYFRAME |
				codecFlag |
				(isStatic ? SKYDIVE_FRAME_FLAGS.STATIC_HEARTBEAT : 0);

			const encodedFrame = encodeSkydiveFrame(
				{
					kind: 'video',
					flags,
					seq,
					tsMs: now,
				},
				capture.buffer,
			);

			const frame: SkydiveCapturedFrame = {
				seq,
				tsMs: now,
				buffer: capture.buffer,
				mimeType: capture.mimeType,
				width: capture.width,
				height: capture.height,
				logicalWidth: capture.logicalWidth,
				logicalHeight: capture.logicalHeight,
				scaleFactor: capture.scaleFactor,
				displayId: capture.displayId,
				changeRatio,
				staticFrame: isStatic,
				encodedFrame,
			};

			this.latestFrame = frame;

			// Single-flight backpressure: if previous frame has not been ACKed yet, drop older pending frame.
			if (this.requireAck && this.awaitingAckSeq !== null) {
				if (this.pendingFrame) {
					this.droppedFrames++;
				} else {
					this.droppedFrames++;
				}
				this.pendingFrame = frame;
				return frame;
			}

			this.dispatchFrameToSubscribers(frame);
			return frame;
		} finally {
			this.capturing = false;
		}
	}

	private dispatchFrameToSubscribers(frame: SkydiveCapturedFrame): void {
		if (this.requireAck) {
			this.awaitingAckSeq = frame.seq;
		}
		this.emittedFrames++;
		this.emit('frame', frame);
	}

	private flushAgentQueue(reason: string): number {
		const count = this.agentQueue.length;
		if (count === 0) {
			return 0;
		}
		const pending = this.agentQueue.splice(0, count);
		for (const item of pending) {
			item.resolve({
				ok: false,
				seq: item.action.seq ?? 0,
				source: 'agent',
				kind: item.action.kind,
				mode: this.mode,
				error: reason,
			});
		}
		return count;
	}

	private async executeDriverAction(action: SkydiveActionMessage): Promise<unknown> {
		this.lastActivityAt = Date.now();
		if (action.overlay) {
			this.setOverlay({
				boxes: action.overlay.boxes ?? [],
				cursor: action.overlay.cursor,
				ttlMs: action.overlay.ttlMs ?? 2_000,
			});
		}

		if (action.kind === 'type' || action.kind === 'press' || action.kind === 'hotkey') {
			return this.driver.keyboard({
				action: action.kind,
				text: action.text,
				key: action.keys?.[0],
				keys: action.keys,
			});
		}

		return this.driver.mouse({
			action: action.kind,
			x: action.x,
			y: action.y,
			x2: action.x2,
			y2: action.y2,
			deltaX: action.dx,
			deltaY: action.dy,
			button: action.button,
			displayId: this.displayId,
			coordinateSpace: action.coordinateSpace,
		});
	}

	/**
	 * Dispatches a desktop input action respecting Human-First Preemption:
	 * - `source: 'human'` immediately takes control (`mode = 'human'`), flushes all queued agent actions,
	 *   and executes immediately.
	 * - `source: 'agent'` is rejected unless `mode === 'agent'`, and executes serially through the agent queue.
	 */
	async dispatchAction(
		actionInput: Omit<SkydiveActionMessage, 'type'>,
	): Promise<SkydiveActionExecutionResult> {
		const seq = actionInput.seq ?? ++this.actionSeq;
		const action: SkydiveActionMessage = {
			type: 'skydive.action',
			...actionInput,
			seq,
		};

		if (action.source === 'human') {
			let preempted = 0;
			const prevMode = this.mode;
			if (this.mode !== 'human') {
				this.mode = 'human';
				this.agentAbortController?.abort();
				this.agentAbortController = null;
				preempted = this.flushAgentQueue('Preempted by human input');
				this.emit('mode', {
					sessionId: this.sessionId,
					previousMode: prevMode,
					mode: 'human',
					reason: 'human_preempt',
					flushedAgentActions: preempted,
				});
			} else {
				preempted = this.flushAgentQueue('Preempted by human input');
			}

			try {
				const detail = await this.executeDriverAction(action);
				const result: SkydiveActionExecutionResult = {
					ok: true,
					seq,
					source: 'human',
					kind: action.kind,
					mode: this.mode,
					preemptedAgentActions: preempted,
					detail,
				};
				this.emit('action', result);
				return result;
			} catch (err) {
				const result: SkydiveActionExecutionResult = {
					ok: false,
					seq,
					source: 'human',
					kind: action.kind,
					mode: this.mode,
					preemptedAgentActions: preempted,
					error: err instanceof Error ? err.message : String(err),
				};
				this.emit('action', result);
				return result;
			}
		}

		// Agent action path
		if (this.mode !== 'agent') {
			const blocked: SkydiveActionExecutionResult = {
				ok: false,
				seq,
				source: 'agent',
				kind: action.kind,
				mode: this.mode,
				error: `Agent action blocked while session mode is "${this.mode}".`,
			};
			this.emit('action', blocked);
			return blocked;
		}

		return new Promise<SkydiveActionExecutionResult>((resolve) => {
			this.agentQueue.push({ action, resolve });
			void this.drainAgentQueue();
		});
	}

	private async drainAgentQueue(): Promise<void> {
		if (this.drainingAgentQueue) {
			return;
		}
		this.drainingAgentQueue = true;
		try {
			while (this.agentQueue.length > 0) {
				if (this.mode !== 'agent') {
					this.flushAgentQueue(`Agent queue halted in mode "${this.mode}"`);
					break;
				}
				const next = this.agentQueue.shift()!;
				const controller = new AbortController();
				this.agentAbortController = controller;

				try {
					const detail = await this.executeDriverAction(next.action);
					if (controller.signal.aborted || this.mode !== 'agent') {
						next.resolve({
							ok: false,
							seq: next.action.seq ?? 0,
							source: 'agent',
							kind: next.action.kind,
							mode: this.mode,
							error: `Agent action aborted (mode=${this.mode})`,
						});
					} else {
						const res: SkydiveActionExecutionResult = {
							ok: true,
							seq: next.action.seq ?? 0,
							source: 'agent',
							kind: next.action.kind,
							mode: this.mode,
							detail,
						};
						this.emit('action', res);
						next.resolve(res);
					}
				} catch (err) {
					const res: SkydiveActionExecutionResult = {
						ok: false,
						seq: next.action.seq ?? 0,
						source: 'agent',
						kind: next.action.kind,
						mode: this.mode,
						error: err instanceof Error ? err.message : String(err),
					};
					this.emit('action', res);
					next.resolve(res);
				} finally {
					if (this.agentAbortController === controller) {
						this.agentAbortController = null;
					}
				}
			}
		} finally {
			this.drainingAgentQueue = false;
		}
	}

	/**
	 * Routes an incoming Control Plane JSON message to the corresponding session operation.
	 */
	async handleControlMessage(msg: SkydiveControlMessage): Promise<unknown> {
		switch (msg.type) {
			case 'skydive.start':
				if (msg.mode) {
					this.setMode(msg.mode, 'start');
				}
				this.start();
				return this.getSnapshot();
			case 'skydive.action':
				return this.dispatchAction(msg);
			case 'skydive.overlay':
				return this.setOverlay({
					boxes: msg.boxes,
					cursor: msg.cursor,
					ttlMs: msg.ttlMs,
				});
			case 'skydive.mode':
				return { mode: this.setMode(msg.mode, msg.reason) };
			case 'skydive.ack':
				this.ackFrame(msg.seq);
				return { acked: msg.seq };
			case 'skydive.stop':
				this.stop(msg.reason);
				return { stopped: true, sessionId: this.sessionId };
			case 'skydive.emergency_stop':
				return this.emergencyStop(msg.reason, msg.targetMode);
		}
	}
}

/**
 * Multi-session manager for Skydive realtime desktop streams and global Kill Switch routing.
 */
export class SkydiveManager {
	private readonly sessions = new Map<string, SkydiveSession>();

	constructor(private readonly driver: DesktopDriver) {}

	startSession(options: SkydiveSessionOptions = {}): SkydiveSession {
		if (options.sessionId && this.sessions.has(options.sessionId)) {
			const existing = this.sessions.get(options.sessionId)!;
			if (!existing.isRunning() && options.autoStart !== false) {
				existing.start();
			}
			return existing;
		}

		const session = new SkydiveSession(this.driver, options);
		this.sessions.set(session.sessionId, session);
		if (options.autoStart !== false) {
			session.start();
		}
		return session;
	}

	getSession(sessionId?: string): SkydiveSession | undefined {
		if (sessionId) {
			return this.sessions.get(sessionId);
		}
		const first = this.sessions.values().next();
		return first.done ? undefined : first.value;
	}

	listSessions(): SkydiveSessionSnapshot[] {
		return [...this.sessions.values()].map((s) => s.getSnapshot());
	}

	stopSession(sessionId: string, reason = 'user_stop'): boolean {
		const session = this.sessions.get(sessionId);
		if (!session) {
			return false;
		}
		session.stop(reason);
		this.sessions.delete(sessionId);
		return true;
	}

	/**
	 * Global Kill Switch endpoint (invoked by Tauri global shortcut or `/v1/skydive/emergency-stop`).
	 */
	emergencyStopAll(
		reason = 'global_emergency_stop',
		targetMode: 'paused' | 'human' = 'paused',
	): Array<{ sessionId: string; mode: SkydiveMode; clearedAgentActions: number }> {
		const results: Array<{
			sessionId: string;
			mode: SkydiveMode;
			clearedAgentActions: number;
		}> = [];
		for (const session of this.sessions.values()) {
			const res = session.emergencyStop(reason, targetMode);
			results.push({
				sessionId: session.sessionId,
				mode: res.mode,
				clearedAgentActions: res.clearedAgentActions,
			});
		}
		return results;
	}

	dispose(): void {
		for (const session of this.sessions.values()) {
			session.stop('manager_dispose');
		}
		this.sessions.clear();
	}
}
