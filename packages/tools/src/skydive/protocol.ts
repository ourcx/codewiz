import type { CoordinateSpace, MouseButton } from '../computer/driver.js';

export type SkydiveMode = 'observe' | 'agent' | 'human' | 'paused';

export type SkydiveActionSource = 'agent' | 'human';

export type SkydiveActionKind =
	| 'move'
	| 'click'
	| 'double_click'
	| 'right_click'
	| 'down'
	| 'up'
	| 'drag'
	| 'scroll'
	| 'type'
	| 'press'
	| 'hotkey';

export interface SkydiveOverlayBox {
	x: number;
	y: number;
	w: number;
	h: number;
	label?: string;
	color?: string;
}

export interface SkydiveOverlayState {
	boxes: SkydiveOverlayBox[];
	cursor?: { x: number; y: number };
	updatedAt: number;
	expiresAt?: number;
}

/** Control Plane JSON messages exchanged over `/ws/skydive/:sessionId`. */
export interface SkydiveStartMessage {
	type: 'skydive.start';
	sessionId?: string;
	displayId?: string;
	/** Target active capture rate (2..15 fps). */
	fps?: number;
	/** JPEG quality (50..80 recommended). */
	quality?: number;
	/** Max output width in pixels (e.g. 1280). */
	maxWidth?: number;
	mode?: SkydiveMode;
	audio?: boolean;
}

export interface SkydiveActionMessage {
	type: 'skydive.action';
	seq?: number;
	source: SkydiveActionSource;
	kind: SkydiveActionKind;
	x?: number;
	y?: number;
	x2?: number;
	y2?: number;
	dx?: number;
	dy?: number;
	button?: MouseButton;
	text?: string;
	keys?: string[];
	coordinateSpace?: CoordinateSpace;
	/** Optional AI perception boxes/cursor to project on Live Screen while acting. */
	overlay?: {
		boxes?: SkydiveOverlayBox[];
		cursor?: { x: number; y: number };
		ttlMs?: number;
	};
}

export interface SkydiveOverlayMessage {
	type: 'skydive.overlay';
	boxes: SkydiveOverlayBox[];
	cursor?: { x: number; y: number };
	ttlMs?: number;
}

export interface SkydiveModeMessage {
	type: 'skydive.mode';
	mode: SkydiveMode;
	reason?: string;
}

export interface SkydiveAckMessage {
	type: 'skydive.ack';
	seq: number;
}

export interface SkydiveStopMessage {
	type: 'skydive.stop';
	reason?: string;
}

export interface SkydiveEmergencyStopMessage {
	type: 'skydive.emergency_stop';
	reason?: string;
	targetMode?: 'paused' | 'human';
}

export type SkydiveControlMessage =
	| SkydiveStartMessage
	| SkydiveActionMessage
	| SkydiveOverlayMessage
	| SkydiveModeMessage
	| SkydiveAckMessage
	| SkydiveStopMessage
	| SkydiveEmergencyStopMessage;

/**
 * Skydive Binary Media Frame layout (16-byte big-endian header + payload):
 *   Offset  Size  Field
 *   0       2     magic   (0x5344 = ASCII "SD")
 *   2       1     kind    (1 = video, 2 = audio)
 *   3       1     flags   (bitmask: keyframe, codec, heartbeat)
 *   4       4     seq     (uint32 BE)
 *   8       8     tsMs    (uint64 BE epoch ms)
 *   16      N     payload (JPEG/WebP/PNG or PCM/Opus bytes)
 */
export const SKYDIVE_HEADER_BYTES = 16;
export const SKYDIVE_FRAME_MAGIC = 0x5344; // 'SD'

export const SKYDIVE_MEDIA_KIND_CODE = {
	video: 1,
	audio: 2,
} as const;

export type SkydiveMediaKind = keyof typeof SKYDIVE_MEDIA_KIND_CODE;

export const SKYDIVE_FRAME_FLAGS = {
	NONE: 0x00,
	KEYFRAME: 0x01,
	JPEG: 0x02,
	WEBP: 0x04,
	PNG: 0x08,
	PCM: 0x10,
	OPUS: 0x20,
	STATIC_HEARTBEAT: 0x40,
} as const;

export interface SkydiveMediaFrameHeader {
	kind: SkydiveMediaKind;
	flags: number;
	seq: number;
	tsMs: number;
}

export interface SkydiveMediaFrame extends SkydiveMediaFrameHeader {
	payload: Uint8Array;
}

export function isSkydiveFrame(data: Uint8Array): boolean {
	if (data.byteLength < SKYDIVE_HEADER_BYTES) {
		return false;
	}
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	return view.getUint16(0, false) === SKYDIVE_FRAME_MAGIC;
}

/**
 * Encodes a 16-byte big-endian Skydive binary header followed by raw media payload.
 */
export function encodeSkydiveFrame(
	header: SkydiveMediaFrameHeader,
	payload: Uint8Array,
): Uint8Array {
	const kindCode = SKYDIVE_MEDIA_KIND_CODE[header.kind];
	if (kindCode === undefined) {
		throw new Error(`Invalid Skydive media kind: ${String(header.kind)}`);
	}
	if (!Number.isInteger(header.seq) || header.seq < 0 || header.seq > 0xffffffff) {
		throw new Error(`Skydive frame seq must be a uint32, got: ${header.seq}`);
	}
	if (!Number.isFinite(header.tsMs) || header.tsMs < 0) {
		throw new Error(`Skydive frame tsMs must be a non-negative integer, got: ${header.tsMs}`);
	}

	const out = new Uint8Array(SKYDIVE_HEADER_BYTES + payload.byteLength);
	const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
	view.setUint16(0, SKYDIVE_FRAME_MAGIC, false);
	view.setUint8(2, kindCode);
	view.setUint8(3, header.flags & 0xff);
	view.setUint32(4, header.seq >>> 0, false);
	view.setBigUint64(8, BigInt(Math.trunc(header.tsMs)), false);
	out.set(payload, SKYDIVE_HEADER_BYTES);
	return out;
}

/**
 * Decodes and validates a 16-byte Skydive binary media frame.
 */
export function decodeSkydiveFrame(data: Uint8Array): SkydiveMediaFrame {
	if (data.byteLength < SKYDIVE_HEADER_BYTES) {
		throw new Error(
			`Skydive frame too short: expected at least ${SKYDIVE_HEADER_BYTES} bytes, got ${data.byteLength}.`,
		);
	}
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const magic = view.getUint16(0, false);
	if (magic !== SKYDIVE_FRAME_MAGIC) {
		throw new Error(
			`Invalid Skydive frame magic: expected 0x${SKYDIVE_FRAME_MAGIC.toString(16)}, got 0x${magic.toString(16)}.`,
		);
	}

	const kindCode = view.getUint8(2);
	let kind: SkydiveMediaKind;
	if (kindCode === SKYDIVE_MEDIA_KIND_CODE.video) {
		kind = 'video';
	} else if (kindCode === SKYDIVE_MEDIA_KIND_CODE.audio) {
		kind = 'audio';
	} else {
		throw new Error(`Unknown Skydive media kind code: ${kindCode}`);
	}

	const flags = view.getUint8(3);
	const seq = view.getUint32(4, false);
	const tsBig = view.getBigUint64(8, false);
	const tsMs = Number(tsBig);
	const payload = data.subarray(SKYDIVE_HEADER_BYTES);

	return {
		kind,
		flags,
		seq,
		tsMs,
		payload,
	};
}
