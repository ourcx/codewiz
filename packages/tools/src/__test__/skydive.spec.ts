import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DesktopDriver, ScreenCaptureResult } from '../computer/driver.js';
import { LocalArtifactStore } from '../core/artifact-store.js';
import type { ToolArtifact, ToolCtx } from '../core/types.js';
import {
	decodeSkydiveFrame,
	encodeSkydiveFrame,
	isSkydiveFrame,
	SKYDIVE_FRAME_FLAGS,
	SKYDIVE_FRAME_MAGIC,
	SKYDIVE_HEADER_BYTES,
} from '../skydive/protocol.js';
import { computeFrameChangeRatio, SkydiveManager, SkydiveSession } from '../skydive/session.js';
import { SkydiveToolPack } from '../skydive/index.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codewiz-skydive-test-'));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

function createMockDriver(options?: { frames?: Buffer[]; mouseDelayMs?: number }): {
	driver: DesktopDriver;
	mouseCalls: Array<Record<string, unknown>>;
	keyboardCalls: Array<Record<string, unknown>>;
} {
	let frameIdx = 0;
	const frames = options?.frames ?? [
		Buffer.from('frame-A-000000000000000000000000'),
		Buffer.from('frame-B-111111111111111111111111'),
	];
	const mouseCalls: Array<Record<string, unknown>> = [];
	const keyboardCalls: Array<Record<string, unknown>> = [];

	const driver: DesktopDriver = {
		platform: 'mock',
		async getDisplays() {
			return [
				{
					displayId: '1',
					index: 1,
					primary: true,
					logicalWidth: 1440,
					logicalHeight: 900,
					physicalWidth: 2880,
					physicalHeight: 1800,
					scaleFactor: 2,
				},
			];
		},
		async captureScreen(): Promise<ScreenCaptureResult> {
			const buf = frames[Math.min(frameIdx, frames.length - 1)];
			frameIdx++;
			return {
				buffer: buf,
				mimeType: 'image/jpeg',
				width: 1280,
				height: 800,
				logicalWidth: 1440,
				logicalHeight: 900,
				scaleFactor: 2,
				displayId: '1',
				capturedAt: Date.now(),
			};
		},
		async mouse(input) {
			if (options?.mouseDelayMs) {
				await new Promise((r) => setTimeout(r, options.mouseDelayMs));
			}
			mouseCalls.push(input as unknown as Record<string, unknown>);
			return {
				ok: true,
				action: input.action,
				displayId: '1',
				scaleFactor: 2,
			};
		},
		async keyboard(input) {
			keyboardCalls.push(input as unknown as Record<string, unknown>);
			return { ok: true, action: input.action };
		},
		async listWindows() {
			return [];
		},
		async focusWindow() {
			return null;
		},
		async getUiTree() {
			return { role: 'AXApplication', children: [] };
		},
		async healthCheck() {
			return { ok: true, status: 'ready', checkedAt: Date.now() };
		},
	};

	return { driver, mouseCalls, keyboardCalls };
}

describe('Skydive 16-byte Binary Media Frame codec', () => {
	it('encodes and decodes exact 16-byte header + payload (video and audio)', () => {
		const payload = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]);
		const tsMs = 1_766_473_299_123; // > 2^32, validates uint64 BE encoding
		const flags = SKYDIVE_FRAME_FLAGS.KEYFRAME | SKYDIVE_FRAME_FLAGS.JPEG;

		const encoded = encodeSkydiveFrame(
			{
				kind: 'video',
				flags,
				seq: 42,
				tsMs,
			},
			payload,
		);

		expect(encoded.byteLength).toBe(SKYDIVE_HEADER_BYTES + payload.byteLength);
		expect(isSkydiveFrame(encoded)).toBe(true);
		const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
		expect(view.getUint16(0, false)).toBe(SKYDIVE_FRAME_MAGIC);

		const decoded = decodeSkydiveFrame(encoded);
		expect(decoded.kind).toBe('video');
		expect(decoded.flags).toBe(flags);
		expect(decoded.seq).toBe(42);
		expect(decoded.tsMs).toBe(tsMs);
		expect(Array.from(decoded.payload)).toEqual(Array.from(payload));

		const audioPayload = new Uint8Array([10, 20, 30]);
		const audioEncoded = encodeSkydiveFrame(
			{
				kind: 'audio',
				flags: SKYDIVE_FRAME_FLAGS.OPUS,
				seq: 7,
				tsMs,
			},
			audioPayload,
		);
		const audioDecoded = decodeSkydiveFrame(audioEncoded);
		expect(audioDecoded.kind).toBe('audio');
		expect(audioDecoded.flags).toBe(SKYDIVE_FRAME_FLAGS.OPUS);
		expect(Array.from(audioDecoded.payload)).toEqual([10, 20, 30]);
	});

	it('rejects truncated buffers, bad magic, and unknown kind codes', () => {
		expect(isSkydiveFrame(new Uint8Array(8))).toBe(false);
		expect(() => decodeSkydiveFrame(new Uint8Array(15))).toThrow(/too short/i);

		const badMagic = new Uint8Array(20);
		badMagic[0] = 0x00;
		badMagic[1] = 0x00;
		expect(() => decodeSkydiveFrame(badMagic)).toThrow(/magic/i);

		const badKind = encodeSkydiveFrame(
			{ kind: 'video', flags: 0, seq: 1, tsMs: 1000 },
			new Uint8Array([1]),
		);
		badKind[2] = 99;
		expect(() => decodeSkydiveFrame(badKind)).toThrow(/kind/i);
	});
});

describe('SkydiveSession adaptive FPS, backpressure, human preemption & kill switch', () => {
	it('drops FPS to idle (0.5fps) on static frames and boosts back to active FPS on change', async () => {
		const staticBuf = Buffer.alloc(1024, 0x22);
		const changedBuf = Buffer.alloc(1024, 0xee);
		expect(computeFrameChangeRatio(staticBuf, staticBuf)).toBe(0);
		expect(computeFrameChangeRatio(staticBuf, changedBuf)).toBe(1);

		const { driver } = createMockDriver({
			frames: [staticBuf, staticBuf, changedBuf],
		});
		const session = new SkydiveSession(driver, {
			fps: 15,
			idleFps: 0.5,
			activeHoldMs: 1_000,
			autoStart: false,
		});

		const t0 = 10_000;
		await session.captureOnce(t0);
		expect(session.getCurrentFps(t0)).toBe(15);

		// Static frame after activeHoldMs -> idle 0.5fps
		const f2 = await session.captureOnce(t0 + 1_500);
		expect(f2?.staticFrame).toBe(true);
		expect(session.isIdle(t0 + 1_500)).toBe(true);
		expect(session.getCurrentFps(t0 + 1_500)).toBe(0.5);

		// Motion frame -> immediately boosts back to 15fps
		const f3 = await session.captureOnce(t0 + 2_000);
		expect(f3?.staticFrame).toBe(false);
		expect(session.getCurrentFps(t0 + 2_000)).toBe(15);
	});

	it('enforces single-flight ACK backpressure by dropping stale frames and flushing freshest on ACK', async () => {
		const { driver } = createMockDriver({
			frames: [
				Buffer.from('frame-1-aaaaaa'),
				Buffer.from('frame-2-bbbbbb'),
				Buffer.from('frame-3-cccccc'),
			],
		});
		const session = new SkydiveSession(driver, {
			requireAck: true,
			autoStart: false,
		});

		const receivedSeqs: number[] = [];
		session.on('frame', (frame) => {
			receivedSeqs.push(frame.seq);
		});

		await session.captureOnce(1000);
		await session.captureOnce(1100);
		await session.captureOnce(1200);

		// Only frame 1 should have been dispatched while waiting for ACK
		expect(receivedSeqs).toEqual([1]);
		expect(session.getSnapshot().droppedFrames).toBe(2);

		// ACKing frame 1 immediately dispatches the freshest pending frame (frame 3), skipping frame 2
		session.ackFrame(1);
		expect(receivedSeqs).toEqual([1, 3]);
	});

	it('preempts queued agent actions immediately on human input', async () => {
		const { driver, mouseCalls } = createMockDriver({ mouseDelayMs: 35 });
		const session = new SkydiveSession(driver, {
			mode: 'agent',
			autoStart: false,
		});

		const modeChanges: Array<{ mode: string; reason?: string }> = [];
		session.on('mode', (ev) => modeChanges.push(ev));

		// Queue 3 agent clicks
		const a1 = session.dispatchAction({ source: 'agent', kind: 'click', x: 0.1, y: 0.1 });
		const a2 = session.dispatchAction({ source: 'agent', kind: 'click', x: 0.2, y: 0.2 });
		const a3 = session.dispatchAction({ source: 'agent', kind: 'click', x: 0.3, y: 0.3 });

		// Human takes over immediately
		const humanRes = await session.dispatchAction({
			source: 'human',
			kind: 'click',
			x: 0.8,
			y: 0.8,
		});

		const [r1, r2, r3] = await Promise.all([a1, a2, a3]);
		expect(humanRes.ok).toBe(true);
		expect(humanRes.mode).toBe('human');
		expect(humanRes.preemptedAgentActions).toBe(2);
		expect(r1.ok).toBe(false);
		expect(r2.ok).toBe(false);
		expect(r2.error).toMatch(/preempted/i);
		expect(r3.ok).toBe(false);
		expect(session.getMode()).toBe('human');
		expect(modeChanges.some((m) => m.mode === 'human' && m.reason === 'human_preempt')).toBe(true);
		// Subsequent agent action is blocked while in human mode
		const blocked = await session.dispatchAction({
			source: 'agent',
			kind: 'click',
			x: 0.5,
			y: 0.5,
		});
		expect(blocked.ok).toBe(false);
		expect(blocked.error).toMatch(/blocked/i);
		expect(mouseCalls.some((c) => c.x === 0.8)).toBe(true);
	});

	it('emergencyStop() immediately clears agent queue, switches to paused, and clears overlays', async () => {
		const { driver } = createMockDriver({ mouseDelayMs: 40 });
		const manager = new SkydiveManager(driver);
		const session = manager.startSession({
			sessionId: 'kill-test',
			mode: 'agent',
			autoStart: false,
		});

		session.setOverlay({
			boxes: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.1, label: 'Submit' }],
			cursor: { x: 0.2, y: 0.15 },
		});
		expect(session.getOverlay()?.boxes).toHaveLength(1);

		const stopListener = vi.fn();
		session.on('emergency_stop', stopListener);

		const p1 = session.dispatchAction({ source: 'agent', kind: 'click', x: 0.2, y: 0.2 });
		const p2 = session.dispatchAction({ source: 'agent', kind: 'click', x: 0.4, y: 0.4 });
		const p3 = session.dispatchAction({ source: 'agent', kind: 'type', text: 'hello' });

		const stopResults = manager.emergencyStopAll('hardware_hotkey');
		expect(stopResults).toEqual([
			{ sessionId: 'kill-test', mode: 'paused', clearedAgentActions: 2 },
		]);
		expect(stopListener).toHaveBeenCalledTimes(1);
		expect(session.getMode()).toBe('paused');
		expect(session.getOverlay()).toBeNull();

		const [res1, res2, res3] = await Promise.all([p1, p2, p3]);
		expect(res1.ok).toBe(false);
		expect(res2.ok).toBe(false);
		expect(res2.error).toMatch(/emergency stop/i);
		expect(res3.ok).toBe(false);

		manager.dispose();
	});

	it('SkydiveToolPack tools start session, capture latest frame to ArtifactStore, act, and stop', async () => {
		const dir = await makeTempDir();
		const store = new LocalArtifactStore({ artifactsDir: dir });
		const { driver } = createMockDriver();
		const pack = new SkydiveToolPack({ driver, artifactStore: store });
		const tools = Object.fromEntries(pack.list().map((t) => [t.name, t]));

		const emitted: ToolArtifact[] = [];
		const ctx: ToolCtx = {
			signal: new AbortController().signal,
			artifactStore: store,
			emitMedia: (art) => emitted.push(art),
		};

		const started = (await tools.skydive_start_session.handler(
			{ sessionId: 's1', fps: 10, mode: 'agent' },
			ctx,
		)) as Record<string, unknown>;
		expect(started.sessionId).toBe('s1');
		expect(started.frameSeq).toBe(1);

		const latest = (await tools.skydive_latest_frame.handler({ sessionId: 's1' }, ctx)) as {
			artifact: ToolArtifact;
			seq: number;
		};
		expect(latest.seq).toBe(1);
		expect(latest.artifact.kind).toBe('video_frame');
		expect(emitted).toHaveLength(1);

		const acted = (await tools.skydive_act.handler(
			{
				sessionId: 's1',
				kind: 'click',
				x: 0.5,
				y: 0.5,
				overlayCursor: { x: 0.5, y: 0.5 },
			},
			ctx,
		)) as { ok: boolean };
		expect(acted.ok).toBe(true);

		const stopped = (await tools.skydive_stop_session.handler({ sessionId: 's1' }, ctx)) as {
			stopped: boolean;
		};
		expect(stopped.stopped).toBe(true);

		await pack.dispose();
	});
});
