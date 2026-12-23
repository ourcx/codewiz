import type { ToolPackHealth } from '../core/types.js';

export type CoordinateSpace = 'normalized' | 'logical' | 'physical';

export interface DisplayMetrics {
	displayId: string;
	index: number;
	name?: string;
	primary?: boolean;
	logicalWidth: number;
	logicalHeight: number;
	physicalWidth: number;
	physicalHeight: number;
	scaleFactor: number;
	originX?: number;
	originY?: number;
}

export interface Point2D {
	x: number;
	y: number;
}

export interface Rect2D {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface CaptureScreenOptions {
	displayId?: string;
	region?: Rect2D;
	coordinateSpace?: CoordinateSpace;
	maxWidth?: number;
	format?: 'jpeg' | 'png';
	quality?: number;
}

export interface ScreenCaptureResult {
	buffer: Buffer;
	mimeType: 'image/jpeg' | 'image/png';
	width: number;
	height: number;
	logicalWidth: number;
	logicalHeight: number;
	scaleFactor: number;
	displayId: string;
	capturedAt: number;
}

export type MouseActionKind =
	'move' | 'click' | 'double_click' | 'right_click' | 'down' | 'up' | 'drag' | 'scroll';

export type MouseButton = 'left' | 'right' | 'middle';

export interface MouseActionInput {
	action: MouseActionKind;
	x?: number;
	y?: number;
	/** End coordinates for drag actions. */
	x2?: number;
	y2?: number;
	/** Scroll delta (positive = down/right or standard wheel units). */
	deltaX?: number;
	deltaY?: number;
	button?: MouseButton;
	displayId?: string;
	/**
	 * Coordinate space for x/y/x2/y2.
	 * - 'normalized': [0..1] relative to display dimensions (recommended, immune to HiDPI)
	 * - 'logical': OS logical points (e.g. 1440x900 on 2x Retina)
	 * - 'physical': captured backing pixels (divided by scaleFactor automatically)
	 * Defaults to auto-detection: values within [0..1] are treated as normalized unless specified.
	 */
	coordinateSpace?: CoordinateSpace;
	durationMs?: number;
}

export interface MouseActionResult {
	ok: boolean;
	action: MouseActionKind;
	logicalPoint?: Point2D;
	normalizedPoint?: Point2D;
	endLogicalPoint?: Point2D;
	displayId: string;
	scaleFactor: number;
}

export type KeyboardActionKind = 'type' | 'press' | 'hotkey';

export interface KeyboardActionInput {
	action: KeyboardActionKind;
	/** Text to type when action === 'type' (supports Unicode / CJK). */
	text?: string;
	/** Single key name for 'press' (e.g. 'enter', 'escape', 'tab', 'a'). */
	key?: string;
	/** Key sequence for 'hotkey' (e.g. ['cmd', 'c'] or ['ctrl', 'shift', 'p']). */
	keys?: string[];
	/** Preserve and restore system clipboard when using clipboard paste fallback for Unicode. */
	preserveClipboard?: boolean;
}

export interface KeyboardActionResult {
	ok: boolean;
	action: KeyboardActionKind;
	detail?: string;
}

export interface DesktopWindowInfo {
	id: string;
	pid: number;
	appName: string;
	title: string;
	bounds?: Rect2D;
	focused?: boolean;
	minimized?: boolean;
}

export interface FocusWindowInput {
	pid?: number;
	appName?: string;
	title?: string;
	windowId?: string;
}

export interface UiTreeOptions {
	pid?: number;
	appName?: string;
	maxDepth?: number;
	maxNodes?: number;
}

export interface UiTreeNode {
	role: string;
	title?: string;
	name?: string;
	value?: string;
	description?: string;
	bounds?: Rect2D;
	enabled?: boolean;
	focused?: boolean;
	children?: UiTreeNode[];
	truncated?: boolean;
}

/**
 * Cross-platform desktop automation driver abstraction.
 * All drivers accept normalized [0..1] or logical coordinates and handle HiDPI scaling internally.
 */
export interface DesktopDriver {
	readonly platform: NodeJS.Platform | 'mock';
	getDisplays(): Promise<DisplayMetrics[]>;
	captureScreen(options?: CaptureScreenOptions): Promise<ScreenCaptureResult>;
	mouse(input: MouseActionInput): Promise<MouseActionResult>;
	keyboard(input: KeyboardActionInput): Promise<KeyboardActionResult>;
	listWindows(): Promise<DesktopWindowInfo[]>;
	focusWindow(target: FocusWindowInput): Promise<DesktopWindowInfo | null>;
	getUiTree(options?: UiTreeOptions): Promise<UiTreeNode>;
	healthCheck(): Promise<ToolPackHealth>;
	dispose?(): Promise<void> | void;
}

function clamp(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) {
		return min;
	}
	return Math.min(max, Math.max(min, value));
}

/**
 * Infers coordinate space when caller did not specify one explicitly:
 * values in [0, 1] for both axes are treated as normalized screen coordinates.
 */
export function inferCoordinateSpace(
	x: number,
	y: number,
	explicit?: CoordinateSpace,
): CoordinateSpace {
	if (explicit) {
		return explicit;
	}
	if (x >= 0 && x <= 1 && y >= 0 && y <= 1) {
		return 'normalized';
	}
	return 'logical';
}

/**
 * Converts a point from normalized [0..1], logical, or physical pixel space into
 * OS global logical coordinates (applying display origin offset and Retina scaleFactor).
 */
export function toLogicalPoint(
	x: number,
	y: number,
	metrics: DisplayMetrics,
	coordinateSpace?: CoordinateSpace,
): Point2D {
	const space = inferCoordinateSpace(x, y, coordinateSpace);
	const originX = metrics.originX ?? 0;
	const originY = metrics.originY ?? 0;
	const scale = metrics.scaleFactor > 0 ? metrics.scaleFactor : 1;

	if (space === 'normalized') {
		const nx = clamp(x, 0, 1);
		const ny = clamp(y, 0, 1);
		return {
			x: Math.round(originX + nx * metrics.logicalWidth),
			y: Math.round(originY + ny * metrics.logicalHeight),
		};
	}

	if (space === 'physical') {
		const lx = clamp(x / scale, 0, metrics.logicalWidth);
		const ly = clamp(y / scale, 0, metrics.logicalHeight);
		return {
			x: Math.round(originX + lx),
			y: Math.round(originY + ly),
		};
	}

	// Already in display-relative or global logical space: clamp within display bounds if relative.
	const lx = clamp(x, originX, originX + metrics.logicalWidth);
	const ly = clamp(y, originY, originY + metrics.logicalHeight);
	return {
		x: Math.round(lx),
		y: Math.round(ly),
	};
}

/**
 * Converts a logical or physical point to normalized [0..1] coordinates relative to a display.
 */
export function normalizePoint(
	x: number,
	y: number,
	metrics: DisplayMetrics,
	fromSpace: CoordinateSpace = 'logical',
): Point2D {
	if (fromSpace === 'normalized') {
		return {
			x: clamp(x, 0, 1),
			y: clamp(y, 0, 1),
		};
	}

	const originX = metrics.originX ?? 0;
	const originY = metrics.originY ?? 0;
	const scale = metrics.scaleFactor > 0 ? metrics.scaleFactor : 1;

	if (fromSpace === 'physical') {
		const physW = metrics.physicalWidth || metrics.logicalWidth * scale;
		const physH = metrics.physicalHeight || metrics.logicalHeight * scale;
		return {
			x: physW > 0 ? clamp(x / physW, 0, 1) : 0,
			y: physH > 0 ? clamp(y / physH, 0, 1) : 0,
		};
	}

	const relX = x - originX;
	const relY = y - originY;
	return {
		x: metrics.logicalWidth > 0 ? clamp(relX / metrics.logicalWidth, 0, 1) : 0,
		y: metrics.logicalHeight > 0 ? clamp(relY / metrics.logicalHeight, 0, 1) : 0,
	};
}

/**
 * Converts a rectangle into global OS logical coordinates.
 */
export function toLogicalRect(
	rect: Rect2D,
	metrics: DisplayMetrics,
	coordinateSpace?: CoordinateSpace,
): Rect2D {
	const space =
		coordinateSpace ??
		(rect.x >= 0 &&
		rect.x <= 1 &&
		rect.y >= 0 &&
		rect.y <= 1 &&
		rect.width > 0 &&
		rect.width <= 1 &&
		rect.height > 0 &&
		rect.height <= 1
			? 'normalized'
			: 'logical');

	const originX = metrics.originX ?? 0;
	const originY = metrics.originY ?? 0;
	const scale = metrics.scaleFactor > 0 ? metrics.scaleFactor : 1;

	if (space === 'normalized') {
		const x = Math.round(originX + clamp(rect.x, 0, 1) * metrics.logicalWidth);
		const y = Math.round(originY + clamp(rect.y, 0, 1) * metrics.logicalHeight);
		const width = Math.max(1, Math.round(clamp(rect.width, 0, 1) * metrics.logicalWidth));
		const height = Math.max(1, Math.round(clamp(rect.height, 0, 1) * metrics.logicalHeight));
		return { x, y, width, height };
	}

	if (space === 'physical') {
		return {
			x: Math.round(originX + rect.x / scale),
			y: Math.round(originY + rect.y / scale),
			width: Math.max(1, Math.round(rect.width / scale)),
			height: Math.max(1, Math.round(rect.height / scale)),
		};
	}

	return {
		x: Math.round(rect.x),
		y: Math.round(rect.y),
		width: Math.max(1, Math.round(rect.width)),
		height: Math.max(1, Math.round(rect.height)),
	};
}

/**
 * Fallback driver returned on platforms without a native desktop implementation yet.
 */
export class UnsupportedDesktopDriver implements DesktopDriver {
	public readonly platform: NodeJS.Platform;

	constructor(platform: NodeJS.Platform = process.platform) {
		this.platform = platform;
	}

	private fail(operation: string): never {
		throw new Error(
			`Desktop automation (${operation}) is not supported on platform "${this.platform}" yet. macOS is supported out of the box.`,
		);
	}

	async getDisplays(): Promise<DisplayMetrics[]> {
		return [];
	}

	async captureScreen(): Promise<ScreenCaptureResult> {
		this.fail('captureScreen');
	}

	async mouse(): Promise<MouseActionResult> {
		this.fail('mouse');
	}

	async keyboard(): Promise<KeyboardActionResult> {
		this.fail('keyboard');
	}

	async listWindows(): Promise<DesktopWindowInfo[]> {
		this.fail('listWindows');
	}

	async focusWindow(): Promise<DesktopWindowInfo | null> {
		this.fail('focusWindow');
	}

	async getUiTree(): Promise<UiTreeNode> {
		this.fail('getUiTree');
	}

	async healthCheck(): Promise<ToolPackHealth> {
		return {
			ok: false,
			status: 'unavailable',
			message: `No native desktop driver available for platform "${this.platform}".`,
			details: { platform: this.platform },
			checkedAt: Date.now(),
		};
	}
}
