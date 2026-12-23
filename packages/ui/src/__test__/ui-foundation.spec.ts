import { describe, expect, it, vi } from 'vitest';
import { TauriBridge } from '../bridge/tauri-bridge.js';
import {
	decodeBinaryFrameHeader,
	SKYDIVE_FRAME_HEADER_BYTES,
	SKYDIVE_FRAME_MAGIC,
} from '../bridge/types.js';
import { WsBridge } from '../bridge/ws-bridge.js';
import { isThemeMode, readTerminalThemeFromCss, resolveTheme } from '../tokens/theme.js';

describe('@codewiz/ui tokens/theme', () => {
	it('validates and resolves theme modes', () => {
		expect(isThemeMode('dark')).toBe(true);
		expect(isThemeMode('light')).toBe(true);
		expect(isThemeMode('system')).toBe(true);
		expect(isThemeMode('vscode')).toBe(true);
		expect(isThemeMode('neon')).toBe(false);

		expect(resolveTheme('dark')).toBe('dark');
		expect(resolveTheme('light')).toBe('light');
		expect(resolveTheme('vscode')).toBe('vscode');
		expect(['dark', 'light']).toContain(resolveTheme('system'));
	});

	it('returns fallback terminal theme tokens in non-DOM environments', () => {
		const term = readTerminalThemeFromCss();
		expect(term.background).toBeTruthy();
		expect(term.foreground).toBeTruthy();
		expect(term.blue).toBeTruthy();
	});
});

describe('@codewiz/ui bridge/types decodeBinaryFrameHeader', () => {
	it('decodes a 16-byte Skydive binary video frame header and slices payload', () => {
		const payloadBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
		const buf = new ArrayBuffer(SKYDIVE_FRAME_HEADER_BYTES + payloadBytes.length);
		const view = new DataView(buf);
		view.setUint16(0, SKYDIVE_FRAME_MAGIC, false);
		view.setUint8(2, 1); // video
		view.setUint8(3, 0x02); // flags
		view.setUint32(4, 42, false);
		const tsMs = 1_766_473_000_123;
		view.setUint32(8, Math.floor(tsMs / 0x1_0000_0000), false);
		view.setUint32(12, tsMs >>> 0, false);
		new Uint8Array(buf, SKYDIVE_FRAME_HEADER_BYTES).set(payloadBytes);

		const decoded = decodeBinaryFrameHeader(buf);
		expect(decoded.header).toEqual({
			magic: SKYDIVE_FRAME_MAGIC,
			kind: 'video',
			flags: 0x02,
			seq: 42,
			tsMs,
		});
		expect(Array.from(new Uint8Array(decoded.payload))).toEqual([0xff, 0xd8, 0xff, 0xe0]);
	});

	it('returns null header on invalid magic or truncated buffer', () => {
		const short = new ArrayBuffer(8);
		expect(decodeBinaryFrameHeader(short).header).toBeNull();

		const badMagic = new ArrayBuffer(20);
		new DataView(badMagic).setUint16(0, 0x1234, false);
		expect(decodeBinaryFrameHeader(badMagic).header).toBeNull();
	});
});

describe('@codewiz/ui bridge/WsBridge', () => {
	it('routes REST commands with bearer authorization header', async () => {
		const fetchMock = vi.fn(async () => ({
			ok: true,
			status: 200,
			text: async () => JSON.stringify({ seq: 7 }),
		}));
		vi.stubGlobal('fetch', fetchMock);
		try {
			const bridge = new WsBridge({
				httpUrl: 'http://127.0.0.1:4876',
				token: 'test-token-12345678901234567890123456789012',
			});
			const result = await bridge.dispatch({
				type: 'swarm/post',
				channelId: 'general',
				text: '@worker-1 hello',
			});
			expect(result.ok).toBe(true);
			expect(result.data).toEqual({ seq: 7 });
			expect(fetchMock).toHaveBeenCalledWith(
				'http://127.0.0.1:4876/v1/swarm/messages',
				expect.objectContaining({
					method: 'POST',
					headers: expect.objectContaining({
						authorization: 'Bearer test-token-12345678901234567890123456789012',
					}),
				}),
			);
			bridge.dispose();
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe('@codewiz/ui bridge/TauriBridge reconnect hygiene', () => {
	it('disposes previous WsBridge and avoids duplicate listener callbacks on repeated connect()', async () => {
		class MockWebSocket {
			public static readonly CONNECTING = 0;
			public static readonly OPEN = 1;
			public static readonly CLOSED = 3;
			public static instances: MockWebSocket[] = [];

			public readyState = MockWebSocket.CONNECTING;
			public binaryType = 'blob';
			public sent: unknown[] = [];
			public closed = false;
			public onopen: (() => void) | null = null;
			public onmessage: ((event: { data: unknown }) => void) | null = null;
			public onerror: (() => void) | null = null;
			public onclose: (() => void) | null = null;

			public constructor(public readonly url: string) {
				MockWebSocket.instances.push(this);
				queueMicrotask(() => {
					if (!this.closed) {
						this.readyState = MockWebSocket.OPEN;
						this.onopen?.();
					}
				});
			}

			public send(data: unknown): void {
				this.sent.push(data);
			}

			public close(): void {
				this.closed = true;
				this.readyState = MockWebSocket.CLOSED;
				this.onclose?.();
			}

			public emitServerJson(obj: Record<string, unknown>): void {
				this.onmessage?.({ data: JSON.stringify(obj) });
			}
		}

		let daemonGen = 0;
		const invokeMock = vi.fn(async (cmd: string) => {
			if (cmd === 'get_daemon_info') {
				daemonGen += 1;
				return {
					httpUrl: `http://127.0.0.1:${4876 + daemonGen}`,
					wsUrl: `ws://127.0.0.1:${4876 + daemonGen}/ws`,
					token: `token-gen-${daemonGen}-0123456789012345678901234567`,
				};
			}
			return null;
		});

		const fetchMock = vi.fn(async () => ({
			ok: true,
			status: 200,
			text: async () => JSON.stringify({ rev: daemonGen }),
		}));

		vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke: invokeMock } });
		vi.stubGlobal('WebSocket', MockWebSocket);
		vi.stubGlobal('fetch', fetchMock);

		try {
			const bridge = new TauriBridge();
			const stateSpy = vi.fn();
			const streamSpy = vi.fn();
			const unsubState = bridge.subscribe(stateSpy);
			const unsubStream = bridge.subscribeStream('swarm-events', streamSpy);

			await bridge.connect();
			expect(MockWebSocket.instances).toHaveLength(1);
			const firstWs = MockWebSocket.instances[0];
			expect(firstWs.closed).toBe(false);
			expect(JSON.parse(String(firstWs.sent[0]))).toMatchObject({
				type: 'hello',
				token: 'token-gen-1-0123456789012345678901234567',
			});

			// Simulate daemon restart with new port/token and calling connect() again.
			await bridge.connect();
			expect(firstWs.closed).toBe(true);
			expect(MockWebSocket.instances).toHaveLength(2);
			const secondWs = MockWebSocket.instances[1];
			expect(secondWs.closed).toBe(false);
			expect(JSON.parse(String(secondWs.sent[0]))).toMatchObject({
				type: 'hello',
				token: 'token-gen-2-0123456789012345678901234567',
			});

			stateSpy.mockClear();
			streamSpy.mockClear();

			// Messages from the old socket must be ignored; messages from the new socket fire once.
			firstWs.emitServerJson({ type: 'state/full', rev: 99, payload: { stale: true } });
			secondWs.emitServerJson({ type: 'state/full', rev: 10, payload: { fresh: true } });
			secondWs.emitServerJson({
				type: 'swarm.post',
				channel: 'swarm-events',
				seq: 5,
				ts: Date.now(),
				payload: { text: 'ok' },
			});

			expect(stateSpy).toHaveBeenCalledTimes(1);
			expect(stateSpy.mock.calls[0][0]).toMatchObject({ rev: 10, fresh: true });
			expect(streamSpy).toHaveBeenCalledTimes(1);

			// Unsubscribing after reconnect must cleanly detach from the new inner WsBridge.
			unsubState();
			unsubStream();
			secondWs.emitServerJson({ type: 'state/full', rev: 11, payload: { afterUnsub: true } });
			secondWs.emitServerJson({
				type: 'swarm.post',
				channel: 'swarm-events',
				seq: 6,
				ts: Date.now(),
				payload: { text: 'ignored' },
			});
			expect(stateSpy).toHaveBeenCalledTimes(1);
			expect(streamSpy).toHaveBeenCalledTimes(1);

			bridge.dispose();
			expect(secondWs.closed).toBe(true);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
