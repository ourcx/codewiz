import * as crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type {
	AppStateSnapshot,
	ClientCommand,
	WsEventEnvelope,
	WsServerFrame,
	WsTopic,
} from '@codewiz/shared';
import type { AuthPrincipal, RemoteAuthManager } from './remote-auth.js';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_EVENT_HISTORY = 500;

export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
	const len = payload.length;
	let header: Buffer;
	if (len < 126) {
		header = Buffer.allocUnsafe(2);
		header[0] = 0x80 | (opcode & 0x0f);
		header[1] = len;
	} else if (len < 65_536) {
		header = Buffer.allocUnsafe(4);
		header[0] = 0x80 | (opcode & 0x0f);
		header[1] = 126;
		header.writeUInt16BE(len, 2);
	} else {
		header = Buffer.allocUnsafe(10);
		header[0] = 0x80 | (opcode & 0x0f);
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(len), 2);
	}
	return Buffer.concat([header, payload]);
}

interface DecodedWsFrame {
	fin: boolean;
	opcode: number;
	payload: Buffer;
	bytesConsumed: number;
}

export function tryDecodeWsFrame(buffer: Buffer): DecodedWsFrame | null {
	if (buffer.length < 2) {
		return null;
	}
	const firstByte = buffer[0]!;
	const secondByte = buffer[1]!;
	const fin = (firstByte & 0x80) !== 0;
	const opcode = firstByte & 0x0f;
	const masked = (secondByte & 0x80) !== 0;
	let payloadLen = secondByte & 0x7f;
	let offset = 2;

	if (payloadLen === 126) {
		if (buffer.length < offset + 2) {
			return null;
		}
		payloadLen = buffer.readUInt16BE(offset);
		offset += 2;
	} else if (payloadLen === 127) {
		if (buffer.length < offset + 8) {
			return null;
		}
		const bigLen = buffer.readBigUInt64BE(offset);
		if (bigLen > BigInt(MAX_FRAME_BYTES)) {
			throw new Error('WebSocket frame exceeds maximum allowed size');
		}
		payloadLen = Number(bigLen);
		offset += 8;
	}

	if (payloadLen > MAX_FRAME_BYTES) {
		throw new Error('WebSocket frame exceeds maximum allowed size');
	}

	const maskBytes = masked ? 4 : 0;
	if (buffer.length < offset + maskBytes + payloadLen) {
		return null;
	}

	let maskKey: Buffer | undefined;
	if (masked) {
		maskKey = buffer.subarray(offset, offset + 4);
		offset += 4;
	}

	const rawPayload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
	if (maskKey) {
		for (let i = 0; i < rawPayload.length; i++) {
			rawPayload[i] = rawPayload[i]! ^ maskKey[i % 4]!;
		}
	}

	return {
		fin,
		opcode,
		payload: rawPayload,
		bytesConsumed: offset + payloadLen,
	};
}

interface WsClientConnection {
	id: string;
	socket: Duplex;
	channel: 'main' | 'skydive';
	skydiveSessionId?: string;
	principal: AuthPrincipal | null;
	topics: Set<WsTopic>;
	explicitTopics: Set<string>;
	buffer: Buffer;
	fragOpcode?: number;
	fragChunks: Buffer[];
	closed: boolean;
}

export interface WsHubOptions {
	auth: RemoteAuthManager;
	getSnapshot: () => AppStateSnapshot;
	onCommand: (command: ClientCommand, principal: AuthPrincipal) => Promise<unknown>;
	onSkydiveControl?: (
		sessionId: string,
		message: Record<string, unknown>,
		principal: AuthPrincipal,
	) => Promise<unknown>;
}

/**
 * Pure Node.js RFC 6455 WebSocket Hub (zero external dependencies).
 * Supports:
 * - Header Bearer auth OR first-frame `{ type: 'hello', token }` auth (no long-lived tokens in URL query)
 * - Topic subscriptions & `lastSeq` event replay from ring buffer
 * - JSON text frames (events/commands) and Binary frames (Skydive 16B live media stream)
 */
export class WsHub {
	private readonly clients = new Set<WsClientConnection>();
	private readonly history: WsEventEnvelope[] = [];
	private seq = 0;

	public constructor(private readonly options: WsHubOptions) {}

	public getSeq(): number {
		return this.seq;
	}

	public getClientCount(): number {
		return this.clients.size;
	}

	public handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
		const url = new URL(request.url ?? '/', 'http://127.0.0.1');
		const skydiveMatch = /^\/ws\/skydive\/([a-zA-Z0-9_-]+)$/.exec(url.pathname);
		const isMainWs = url.pathname === '/ws';
		if (!isMainWs && !skydiveMatch) {
			return false;
		}

		const wsKey = request.headers['sec-websocket-key'];
		if (typeof wsKey !== 'string' || !wsKey.trim()) {
			socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
			socket.destroy();
			return true;
		}

		const acceptKey = crypto
			.createHash('sha1')
			.update(wsKey.trim() + WS_MAGIC_GUID)
			.digest('base64');

		const headers = [
			'HTTP/1.1 101 Switching Protocols',
			'Upgrade: websocket',
			'Connection: Upgrade',
			`Sec-WebSocket-Accept: ${acceptKey}`,
		];
		const proto = request.headers['sec-websocket-protocol'];
		if (typeof proto === 'string' && proto.trim()) {
			const firstProto = proto.split(',')[0]?.trim();
			if (firstProto) {
				headers.push(`Sec-WebSocket-Protocol: ${firstProto}`);
			}
		}
		socket.write(`${headers.join('\r\n')}\r\n\r\n`);

		const initialPrincipal = this.options.auth.authenticateHeader(request.headers.authorization);
		const conn: WsClientConnection = {
			id: `ws_${crypto.randomUUID().slice(0, 8)}`,
			socket,
			channel: skydiveMatch ? 'skydive' : 'main',
			skydiveSessionId: skydiveMatch?.[1],
			principal: initialPrincipal,
			topics: new Set<WsTopic>([
				'swarm',
				'tasks',
				'approvals',
				'context',
				'tools',
				'skydive',
				'system',
			]),
			explicitTopics: new Set<string>(),
			buffer: head.length > 0 ? Buffer.from(head) : Buffer.alloc(0),
			fragChunks: [],
			closed: false,
		};

		this.clients.add(conn);

		if (conn.principal && conn.channel === 'main') {
			this.sendJson(conn, { type: 'snapshot', snapshot: this.options.getSnapshot() });
		}

		socket.on('data', (chunk: Buffer) => {
			conn.buffer = conn.buffer.length > 0 ? Buffer.concat([conn.buffer, chunk]) : chunk;
			this.drainClientBuffer(conn);
		});
		socket.on('end', () => {
			socket.end();
			this.cleanupClient(conn);
		});
		socket.on('close', () => this.cleanupClient(conn));
		socket.on('error', () => this.cleanupClient(conn));

		if (conn.buffer.length > 0) {
			this.drainClientBuffer(conn);
		}
		return true;
	}

	public broadcastEvent<TPayload>(
		topic: WsTopic,
		type: string,
		payload: TPayload,
	): WsEventEnvelope<TPayload> {
		const envelope: WsEventEnvelope<TPayload> = {
			seq: ++this.seq,
			topic,
			type,
			timestamp: Date.now(),
			payload,
		};
		this.history.push(envelope);
		if (this.history.length > MAX_EVENT_HISTORY) {
			this.history.splice(0, this.history.length - MAX_EVENT_HISTORY);
		}
		for (const client of this.clients) {
			if (
				!client.closed &&
				client.principal &&
				client.channel === 'main' &&
				this.clientMatchesTopic(client, topic)
			) {
				this.sendJson(client, { type: 'event', envelope });
			}
		}
		return envelope;
	}

	private clientMatchesTopic(client: WsClientConnection, topic: WsTopic): boolean {
		if (client.topics.has(topic)) {
			return true;
		}
		if (
			topic === 'skydive' &&
			(client.topics.has('live-screen' as WsTopic) || client.topics.has('live-audio' as WsTopic))
		) {
			return true;
		}
		if (topic === 'swarm' && client.topics.has('swarm-events' as WsTopic)) {
			return true;
		}
		return false;
	}

	public broadcastBinary(skydiveSessionId: string, binaryPayload: Buffer): number {
		const frame = encodeWsFrame(0x2, binaryPayload);
		let delivered = 0;
		for (const client of this.clients) {
			if (
				client.closed ||
				!client.principal ||
				!this.options.auth.hasScope(client.principal, 'read')
			) {
				continue;
			}
			const matchesSkydive =
				(client.channel === 'skydive' && client.skydiveSessionId === skydiveSessionId) ||
				(client.channel === 'main' &&
					(client.explicitTopics.has('skydive') ||
						client.explicitTopics.has('live-screen') ||
						client.explicitTopics.has('live-audio')));
			if (matchesSkydive) {
				try {
					client.socket.write(frame);
					delivered += 1;
				} catch {
					this.cleanupClient(client);
				}
			}
		}
		return delivered;
	}

	public dispose(): void {
		for (const client of [...this.clients]) {
			this.closeClient(client, 1001, 'Daemon shutting down');
		}
	}

	private drainClientBuffer(conn: WsClientConnection): void {
		while (!conn.closed) {
			let frame: DecodedWsFrame | null;
			try {
				frame = tryDecodeWsFrame(conn.buffer);
			} catch (error) {
				this.closeClient(conn, 1009, error instanceof Error ? error.message : 'Frame error');
				return;
			}
			if (!frame) {
				return;
			}
			conn.buffer = conn.buffer.subarray(frame.bytesConsumed);

			if (frame.opcode === 0x8) {
				this.closeClient(conn, 1000, 'Normal closure');
				return;
			}
			if (frame.opcode === 0x9) {
				// Ping -> Pong
				this.writeRaw(conn, encodeWsFrame(0x0a, frame.payload));
				continue;
			}
			if (frame.opcode === 0x0a) {
				continue;
			}

			if (!frame.fin) {
				if (frame.opcode !== 0x0) {
					conn.fragOpcode = frame.opcode;
					conn.fragChunks = [frame.payload];
				} else {
					conn.fragChunks.push(frame.payload);
				}
				continue;
			}

			let opcode = frame.opcode;
			let payload = frame.payload;
			if (opcode === 0x0 && conn.fragOpcode !== undefined) {
				opcode = conn.fragOpcode;
				conn.fragChunks.push(frame.payload);
				payload = Buffer.concat(conn.fragChunks);
				conn.fragOpcode = undefined;
				conn.fragChunks = [];
			}

			if (opcode === 0x1) {
				void this.handleTextMessage(conn, payload.toString('utf8'));
			}
		}
	}

	private async handleTextMessage(conn: WsClientConnection, text: string): Promise<void> {
		let parsed: Record<string, unknown>;
		try {
			const raw: unknown = JSON.parse(text);
			if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
				this.sendJson(conn, { type: 'error', message: 'WebSocket 消息必须为 JSON 对象。' });
				return;
			}
			parsed = raw as Record<string, unknown>;
		} catch {
			this.sendJson(conn, { type: 'error', message: '无法解析 JSON 消息。' });
			return;
		}

		if (parsed.type === 'ping') {
			this.sendJson(conn, {
				type: 'pong',
				ts: typeof parsed.ts === 'number' ? parsed.ts : Date.now(),
			});
			return;
		}

		// First-frame hello authentication (keeps long-lived tokens out of URL query strings)
		if (parsed.type === 'hello') {
			const token = typeof parsed.token === 'string' ? parsed.token : undefined;
			const principal = this.options.auth.authenticate(token);
			if (!principal) {
				this.sendJson(conn, { type: 'error', message: 'WebSocket 鉴权失败。' });
				this.closeClient(conn, 4001, 'Unauthorized');
				return;
			}
			conn.principal = principal;
			if (Array.isArray(parsed.topics) && parsed.topics.length > 0) {
				for (const topic of parsed.topics) {
					if (typeof topic === 'string') {
						conn.topics.add(topic as WsTopic);
						conn.explicitTopics.add(topic);
					}
				}
			}
			const lastSeq =
				typeof parsed.lastSeq === 'number'
					? parsed.lastSeq
					: typeof parsed.sinceSeq === 'number'
						? parsed.sinceSeq
						: undefined;
			if (conn.channel === 'main') {
				if (lastSeq !== undefined && lastSeq > 0) {
					this.replaySince(conn, lastSeq);
				} else {
					this.sendJson(conn, { type: 'snapshot', snapshot: this.options.getSnapshot() });
				}
			}
			if (typeof parsed.id === 'string') {
				this.sendJson(conn, { type: 'ack', id: parsed.id, ok: true });
			}
			return;
		}

		if (!conn.principal) {
			this.sendJson(conn, {
				type: 'error',
				message: '请先通过 hello 帧或 Bearer Header 完成鉴权。',
			});
			this.closeClient(conn, 4001, 'Unauthorized');
			return;
		}

		if (parsed.type === 'subscribe') {
			const topics = Array.isArray(parsed.topics)
				? parsed.topics.filter((t): t is WsTopic => typeof t === 'string')
				: [];
			for (const topic of topics) {
				conn.topics.add(topic);
				conn.explicitTopics.add(topic);
			}
			const cursor =
				typeof parsed.lastSeq === 'number'
					? parsed.lastSeq
					: typeof parsed.sinceSeq === 'number'
						? parsed.sinceSeq
						: undefined;
			if (cursor !== undefined) {
				this.replaySince(conn, cursor);
			}
			return;
		}

		if (parsed.type === 'unsubscribe') {
			const topics = Array.isArray(parsed.topics)
				? parsed.topics.filter((t): t is WsTopic => typeof t === 'string')
				: [];
			for (const topic of topics) {
				conn.topics.delete(topic);
				conn.explicitTopics.delete(topic);
			}
			return;
		}

		if (parsed.type === 'command' && typeof parsed.id === 'string' && parsed.command) {
			try {
				const data = await this.options.onCommand(parsed.command as ClientCommand, conn.principal);
				this.sendJson(conn, { type: 'ack', id: parsed.id, ok: true, data });
			} catch (error) {
				this.sendJson(conn, {
					type: 'ack',
					id: parsed.id,
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}

		if (
			parsed.type === 'stream' &&
			(parsed.topic === 'live-screen' || parsed.topic === 'skydive') &&
			parsed.payload &&
			typeof parsed.payload === 'object' &&
			this.options.onSkydiveControl
		) {
			const payload = parsed.payload as Record<string, unknown>;
			const sid = typeof payload.sessionId === 'string' ? payload.sessionId : '';
			try {
				await this.options.onSkydiveControl(sid, payload, conn.principal);
			} catch (error) {
				this.sendJson(conn, {
					type: 'error',
					message: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}

		if (conn.channel === 'skydive' && conn.skydiveSessionId && this.options.onSkydiveControl) {
			try {
				const data = await this.options.onSkydiveControl(
					conn.skydiveSessionId,
					parsed,
					conn.principal,
				);
				if (typeof parsed.id === 'string') {
					this.sendJson(conn, { type: 'ack', id: parsed.id, ok: true, data });
				}
			} catch (error) {
				this.sendJson(conn, {
					type: 'error',
					message: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	private replaySince(conn: WsClientConnection, lastSeq: number): void {
		const missed = this.history.filter(
			(env) => env.seq > lastSeq && this.clientMatchesTopic(conn, env.topic),
		);
		for (const envelope of missed) {
			this.sendJson(conn, { type: 'event', envelope });
		}
	}

	private sendJson(conn: WsClientConnection, frame: WsServerFrame): void {
		this.writeRaw(conn, encodeWsFrame(0x1, Buffer.from(JSON.stringify(frame), 'utf8')));
	}

	private writeRaw(conn: WsClientConnection, data: Buffer): void {
		if (conn.closed) {
			return;
		}
		try {
			conn.socket.write(data);
		} catch {
			this.cleanupClient(conn);
		}
	}

	private closeClient(conn: WsClientConnection, code: number, reason: string): void {
		if (conn.closed) {
			return;
		}
		const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 120);
		const body = Buffer.allocUnsafe(2 + reasonBuf.length);
		body.writeUInt16BE(code, 0);
		reasonBuf.copy(body, 2);
		try {
			conn.socket.write(encodeWsFrame(0x8, body));
			conn.socket.end();
		} catch {
			// Ignore write error during close
		}
		this.cleanupClient(conn);
	}

	private cleanupClient(conn: WsClientConnection): void {
		if (conn.closed) {
			return;
		}
		conn.closed = true;
		this.clients.delete(conn);
	}
}
