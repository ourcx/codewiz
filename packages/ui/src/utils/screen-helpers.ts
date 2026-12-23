export interface NormalizedPoint {
	x: number;
	y: number;
}

export interface RectLike {
	left: number;
	top: number;
	width: number;
	height: number;
}

function clamp01(value: number): number {
	if (!Number.isFinite(value)) {
		return 0;
	}
	return Math.max(0, Math.min(1, value));
}

function round4(value: number): number {
	return Math.round(value * 10_000) / 10_000;
}

/**
 * Converts DOM pointer coordinates into Retina/HiDPI-independent `[0, 1]` coordinates.
 */
export function normalizePointerCoords(
	clientX: number,
	clientY: number,
	rect: RectLike,
): NormalizedPoint {
	if (rect.width <= 0 || rect.height <= 0) {
		return { x: 0, y: 0 };
	}
	return {
		x: round4(clamp01((clientX - rect.left) / rect.width)),
		y: round4(clamp01((clientY - rect.top) / rect.height)),
	};
}

export function clampSkydiveFps(fps: number): number {
	if (!Number.isFinite(fps)) {
		return 5;
	}
	return Math.max(1, Math.min(30, Math.round(fps)));
}

export function clampSkydiveQuality(quality: number): number {
	if (!Number.isFinite(quality)) {
		return 70;
	}
	return Math.max(20, Math.min(95, Math.round(quality)));
}
