import * as crypto from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UnifiedContextHub } from '../context/hub.js';
import { RemoteAuthManager } from '../gateway/remote-auth.js';
import { createDaemonServer } from '../gateway/server.js';
import { tryDecodeWsFrame } from '../gateway/ws-hub.js';
import { RuntimeRegistry, type WorkerRuntime } from '../runtime/worker-runtime.js';
import { SwarmEngine } from '../swarm/engine.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codewiz-gw-'));
	tempDirs.push(dir);
	return dir;
}

function encodeClientMaskedFrame(opcode: number, payload: Buffer): Buffer {
	const mask = crypto.randomBytes(4);
	const len = payload.length;
	let header: Buffer;
	if (len < 126) {
		header = Buffer.allocUnsafe(2);
		header[0] = 0x80 | opcode;
		header[1] = 0x80 | len;
	} else {
		header = Buffer.allocUnsafe(4);
		header[0] = 0x80 | opcode;
		header[1] = 0x80 | 126;
		header.writeUInt16BE(len, 2);
	}
	const masked = Buffer.allocUnsafe(len);
	for (let i = 0; i < len; i++) {
		masked[i] = payload[i]! ^ mask[i % 4]!;
	}
	return Buffer.concat([header, mask, masked]);
}

async function openRawWs(port: number, urlPath: string, authHeader?: string) {
	const socket = net.connect(port, '127.0.0.1');
	await once(socket, 'connect');
	const key = crypto.randomBytes(16).toString('base64');
	const reqLines = [
		`GET ${urlPath} HTTP/1.1`,
		`Host: 127.0.0.1:${port}`,
		'Upgrade: websocket',
		'Connection: Upgrade',
		`Sec-WebSocket-Key: ${key}`,
		'Sec-WebSocket-Version: 13',
		...(authHeader ? [`Authorization: ${authHeader}`] : []),
		'',
		'',
	];
	socket.write(reqLines.join('\r\n'));

	let incoming = Buffer.alloc(0);
	let upgraded = false;
	const frames: Array<{ opcode: number; payload: Buffer }> = [];
	const waiters: Array<() => void> = [];

	const notify = () => {
		while (waiters.length > 0) {
			waiters.shift()!();
		}
	};

	const parseFrames = () => {
		while (true) {
			const frame = tryDecodeWsFrame(incoming);
			if (!frame) break;
			incoming = incoming.subarray(frame.bytesConsumed);
			frames.push({ opcode: frame.opcode, payload: frame.payload });
			notify();
		}
	};

	await new Promise<void>((resolve, reject) => {
		socket.on('error', reject);
		socket.on('data', (chunk: Buffer) => {
			incoming = Buffer.concat([incoming, chunk]);
			if (!upgraded) {
				const sep = incoming.indexOf('\r\n\r\n');
				if (sep >= 0) {
					const headerStr = incoming.subarray(0, sep).toString('utf8');
					incoming = incoming.subarray(sep + 4);
					upgraded = true;
					if (!headerStr.startsWith('HTTP/1.1 101')) {
						reject(new Error(`WS upgrade failed: ${headerStr}`));
						return;
					}
					parseFrames();
					resolve();
				}
			} else {
				parseFrames();
			}
		});
	});

	return {
		sendJson(obj: unknown) {
			socket.write(encodeClientMaskedFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
		},
		async nextFrame(timeoutMs = 3_000): Promise<{ opcode: number; payload: Buffer }> {
			const deadline = Date.now() + timeoutMs;
			while (frames.length === 0) {
				if (Date.now() > deadline) {
					throw new Error('Timed out waiting for WS frame');
				}
				await new Promise<void>((resolve) => {
					const t = setTimeout(resolve, 50);
					waiters.push(() => {
						clearTimeout(t);
						resolve();
					});
				});
			}
			return frames.shift()!;
		},
		close() {
			socket.destroy();
		},
	};
}

const dummyRuntime: WorkerRuntime = {
	id: 'pi',
	capabilities: { persistent: true, steer: true, fork: true, customTools: true, switchModel: true },
	checkAvailability: async () => ({ available: true, version: 'mock' }),
	startSession: async (o) => ({
		sessionId: o.sessionId,
		backend: 'pi',
		cwd: o.cwd,
		sessionRef: 'r1',
	}),
	sendPrompt: async () => ({ status: 'completed', text: '' }),
	steer: async () => ({ accepted: true }),
	switchModel: async () => undefined,
	abort: async () => undefined,
	disposeSession: async () => undefined,
	dispose: async () => undefined,
};

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
});

describe('RemoteAuthManager', () => {
	it('enforces single-use 6-digit pairing codes, TTL, 5-attempt lockout, scopes, and revocation', async () => {
		let now = 1_000_000;
		const storage = await makeTempDir();
		const auth = new RemoteAuthManager({
			masterToken: 'master-token-must-be-at-least-32-characters-long',
			storageDir: storage,
			pairingTtlMs: 120_000,
			maxFailedAttempts: 5,
			lockoutMs: 300_000,
			now: () => now,
		});
		await auth.init();

		const pair = auth.createPairingCode(['read', 'approve'], 'http://127.0.0.1:4876');
		expect(pair.code).toMatch(/^\d{6}$/);
		expect(pair.expiresAt).toBe(now + 120_000);

		const exchanged = await auth.exchangePairingCode({
			code: pair.code,
			deviceName: 'iPhone',
			platform: 'ios',
		});
		expect(exchanged.token.startsWith('cw_dev_')).toBe(true);
		expect(exchanged.scopes).toEqual(['read', 'approve']);

		// Single-use: second exchange with same code fails
		await expect(
			auth.exchangePairingCode({ code: pair.code, deviceName: 'Replay' }),
		).rejects.toThrow();

		// Authenticate device and verify scopes
		const principal = auth.authenticate(exchanged.token);
		expect(principal?.kind).toBe('device');
		expect(auth.hasScope(principal!, 'read')).toBe(true);
		expect(auth.hasScope(principal!, 'approve')).toBe(true);
		expect(auth.hasScope(principal!, 'skydive')).toBe(false);

		// TTL expiration
		const expiredPair = auth.createPairingCode(['read']);
		now += 121_000;
		await expect(
			auth.exchangePairingCode({ code: expiredPair.code, deviceName: 'Late' }),
		).rejects.toThrow();

		// 5 consecutive failures trigger lockout (already 2 failures above -> 3 more)
		await expect(auth.exchangePairingCode({ code: '000001', deviceName: 'Bad' })).rejects.toThrow();
		await expect(auth.exchangePairingCode({ code: '000002', deviceName: 'Bad' })).rejects.toThrow();
		await expect(auth.exchangePairingCode({ code: '000003', deviceName: 'Bad' })).rejects.toThrow(
			/锁定/,
		);
		await expect(auth.exchangePairingCode({ code: '000004', deviceName: 'Bad' })).rejects.toThrow(
			/锁定/,
		);

		// Revocation immediately invalidates token
		expect(await auth.revokeDevice(exchanged.sessionId)).toBe(true);
		expect(auth.authenticate(exchanged.token)).toBeNull();
	});
});

describe('Daemon HTTP + RFC 6455 WebSocket Gateway', () => {
	it('serves REST, enforces scopes, authenticates WS hello frames, replays lastSeq, and streams Binary Skydive frames', async () => {
		const workspace = await makeTempDir();
		const storage = await makeTempDir();
		const masterToken = 'test-daemon-master-token-with-plenty-of-length-12345';
		let emergencyStopped = false;

		const runtimes = new RuntimeRegistry([dummyRuntime]);
		const contextHub = new UnifiedContextHub({ workspaceRoot: workspace, storageDir: storage });
		const swarm = new SwarmEngine({
			workspaceRoot: workspace,
			storageDir: storage,
			runtimes,
			contextHub,
			enableStallMonitor: false,
		});
		await contextHub.init();
		await swarm.init();

		const handle = createDaemonServer({
			workspaceRoot: workspace,
			masterToken,
			storageDir: storage,
			swarm,
			contextHub,
			runtimes,
			skydive: {
				startSession: async (input) => ({ sessionId: 'sky_1', ...input }),
				sendAction: async (input) => ({ ok: true, ...input }),
				emergencyStop: async (sessionId) => {
					emergencyStopped = true;
					return { stopped: true, sessionId };
				},
			},
		});

		handle.server.listen(0, '127.0.0.1');
		await once(handle.server, 'listening');
		const addr = handle.server.address();
		if (!addr || typeof addr === 'string') {
			throw new Error('Expected TCP port');
		}
		const baseUrl = `http://127.0.0.1:${addr.port}`;

		try {
			// 1. Health & auth enforcement
			const unauthSwarm = await fetch(`${baseUrl}/v1/swarm`);
			expect(unauthSwarm.status).toBe(401);

			const health = (await fetch(`${baseUrl}/v1/health`, {
				headers: { authorization: `Bearer ${masterToken}` },
			}).then((r) => r.json())) as { ok: boolean; workspaceRoot: string };
			expect(health.ok).toBe(true);
			expect(health.workspaceRoot).toBe(workspace);

			// 2. Pair a read-only device and verify 403 on write endpoints
			const pair = (await fetch(`${baseUrl}/v1/remote/pair`, {
				method: 'POST',
				headers: { authorization: `Bearer ${masterToken}`, 'content-type': 'application/json' },
				body: JSON.stringify({ scopes: ['read'] }),
			}).then((r) => r.json())) as { code: string };

			const exchanged = (await fetch(`${baseUrl}/v1/remote/exchange`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ code: pair.code, deviceName: 'ReadOnlyPhone' }),
			}).then((r) => r.json())) as { token: string };

			const roBoardGet = await fetch(`${baseUrl}/v1/swarm/board`, {
				headers: { authorization: `Bearer ${exchanged.token}` },
			});
			expect(roBoardGet.status).toBe(200);

			const roBoardPost = await fetch(`${baseUrl}/v1/swarm/board`, {
				method: 'POST',
				headers: { authorization: `Bearer ${exchanged.token}`, 'content-type': 'application/json' },
				body: JSON.stringify({ author: 'phone', text: 'forbidden write' }),
			});
			expect(roBoardPost.status).toBe(403);

			// 3. Emergency stop endpoint
			const stopRes = (await fetch(`${baseUrl}/v1/skydive/emergency-stop`, {
				method: 'POST',
				headers: { authorization: `Bearer ${masterToken}`, 'content-type': 'application/json' },
				body: JSON.stringify({ sessionId: 'sky_1' }),
			}).then((r) => r.json())) as { stopped: boolean };
			expect(stopRes.stopped).toBe(true);
			expect(emergencyStopped).toBe(true);

			// 4. WebSocket /ws hello auth, command ack, broadcast & lastSeq replay
			const ws = await openRawWs(addr.port, '/ws');
			ws.sendJson({ type: 'hello', id: 'h1', token: masterToken });
			const snapFrame = JSON.parse((await ws.nextFrame()).payload.toString('utf8')) as {
				type: string;
			};
			expect(snapFrame.type).toBe('snapshot');
			const ackHello = JSON.parse((await ws.nextFrame()).payload.toString('utf8')) as {
				type: string;
				id: string;
				ok: boolean;
			};
			expect(ackHello).toEqual({ type: 'ack', id: 'h1', ok: true });

			// Broadcast an event and check seq replay
			const ev = handle.wsHub.broadcastEvent('swarm', 'swarm.ping', { hello: 'world' });
			const pushed = JSON.parse((await ws.nextFrame()).payload.toString('utf8')) as {
				type: string;
				envelope: { seq: number; type: string };
			};
			expect(pushed.type).toBe('event');
			expect(pushed.envelope.seq).toBe(ev.seq);
			ws.close();

			// Reconnect with lastSeq = ev.seq - 1 -> receives missed event directly
			const wsReplay = await openRawWs(addr.port, '/ws');
			wsReplay.sendJson({ type: 'hello', token: masterToken, lastSeq: ev.seq - 1 });
			const replayed = JSON.parse((await wsReplay.nextFrame()).payload.toString('utf8')) as {
				type: string;
				envelope: { seq: number; type: string };
			};
			expect(replayed.type).toBe('event');
			expect(replayed.envelope.seq).toBe(ev.seq);
			wsReplay.close();

			// 5. Skydive JSON events delivered to `live-screen` subscribers (both live & replay)
			const wsLive = await openRawWs(addr.port, '/ws');
			wsLive.sendJson({ type: 'hello', token: masterToken, topics: ['live-screen'] });
			await wsLive.nextFrame(); // initial snapshot
			const skyEv = handle.wsHub.broadcastEvent('skydive', 'skydive.mode', {
				sessionId: 'sky_1',
				mode: 'human',
			});
			const skyPushed = JSON.parse((await wsLive.nextFrame()).payload.toString('utf8')) as {
				type: string;
				envelope: { seq: number; topic: string; type: string };
			};
			expect(skyPushed.type).toBe('event');
			expect(skyPushed.envelope.seq).toBe(skyEv.seq);
			expect(skyPushed.envelope.type).toBe('skydive.mode');
			wsLive.close();

			// Replay skydive event to reconnecting `live-screen` subscriber using `sinceSeq`
			const wsLiveReplay = await openRawWs(addr.port, '/ws');
			wsLiveReplay.sendJson({
				type: 'hello',
				token: masterToken,
				topics: ['live-screen'],
				sinceSeq: skyEv.seq - 1,
			});
			const skyReplayed = JSON.parse((await wsLiveReplay.nextFrame()).payload.toString('utf8')) as {
				type: string;
				envelope: { seq: number; type: string };
			};
			expect(skyReplayed.type).toBe('event');
			expect(skyReplayed.envelope.seq).toBe(skyEv.seq);
			wsLiveReplay.close();
			await new Promise((r) => setTimeout(r, 20));

			// 6. Binary frame streaming on /ws/skydive/:sessionId
			const wsSky = await openRawWs(addr.port, '/ws/skydive/sky_1', `Bearer ${masterToken}`);
			const mockBinaryFrame = Buffer.concat([
				Buffer.from([0x53, 0x4b, 0x01, 0x00, 0x00, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0, 0, 99]),
				Buffer.from('JPEG_BYTES'),
			]);
			const delivered = handle.wsHub.broadcastBinary('sky_1', mockBinaryFrame);
			expect(delivered).toBe(1);
			const receivedBin = await wsSky.nextFrame();
			expect(receivedBin.opcode).toBe(0x2);
			expect(receivedBin.payload.equals(mockBinaryFrame)).toBe(true);
			wsSky.close();
		} finally {
			await handle.dispose();
			await swarm.dispose();
		}
	});
});
