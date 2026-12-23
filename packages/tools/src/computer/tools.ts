import { LocalArtifactStore } from '../core/artifact-store.js';
import {
	type AnyAgentTool,
	type ArtifactStore,
	defineAgentTool,
	type ToolCtx,
} from '../core/types.js';
import type {
	CoordinateSpace,
	DesktopDriver,
	KeyboardActionKind,
	MouseActionKind,
	MouseButton,
} from './driver.js';

function resolveArtifactStore(ctx: ToolCtx, fallback: ArtifactStore): ArtifactStore {
	if (ctx.artifactStore) {
		return ctx.artifactStore;
	}
	if (ctx.artifactsDir && ctx.artifactsDir !== fallback.artifactsDir) {
		return new LocalArtifactStore({ artifactsDir: ctx.artifactsDir });
	}
	return fallback;
}

export function createComputerTools(
	driver: DesktopDriver,
	defaultArtifactStore: ArtifactStore,
): AnyAgentTool[] {
	const computerScreenshot = defineAgentTool<{
		displayId?: string;
		region?: { x: number; y: number; width: number; height: number };
		coordinateSpace?: CoordinateSpace;
		maxWidth?: number;
		format?: 'jpeg' | 'png';
		quality?: number;
		includePreview?: boolean;
	}>({
		name: 'computer_screenshot',
		description:
			'Capture the desktop screen (or a display/region), persist it as a ToolArtifact, and return dimensions, Retina scaleFactor, and artifact metadata.',
		category: 'computer',
		sideEffect: 'read',
		approval: 'never',
		inputSchema: {
			type: 'object',
			properties: {
				displayId: { type: 'string', description: 'Optional display ID or 1-based index.' },
				region: {
					type: 'object',
					description: 'Optional capture region in normalized [0..1] or logical coordinates.',
					properties: {
						x: { type: 'number' },
						y: { type: 'number' },
						width: { type: 'number' },
						height: { type: 'number' },
					},
					required: ['x', 'y', 'width', 'height'],
				},
				coordinateSpace: {
					type: 'string',
					enum: ['normalized', 'logical', 'physical'],
				},
				maxWidth: {
					type: 'number',
					description: 'Optional max output width in pixels to save tokens/bandwidth.',
				},
				format: { type: 'string', enum: ['jpeg', 'png'] },
				quality: { type: 'number', minimum: 10, maximum: 100 },
				includePreview: {
					type: 'boolean',
					description: 'Include inline base64 preview if under store preview limit.',
				},
			},
		},
		handler: async (args, ctx) => {
			const capture = await driver.captureScreen({
				displayId: args.displayId,
				region: args.region,
				coordinateSpace: args.coordinateSpace,
				maxWidth: args.maxWidth,
				format: args.format,
				quality: args.quality,
			});
			const store = resolveArtifactStore(ctx, defaultArtifactStore);
			const artifact = await store.save({
				kind: 'image',
				mimeType: capture.mimeType,
				data: capture.buffer,
				label: `desktop-${capture.displayId}`,
				width: capture.width,
				height: capture.height,
				logicalWidth: capture.logicalWidth,
				logicalHeight: capture.logicalHeight,
				scaleFactor: capture.scaleFactor,
				includePreview: args.includePreview,
				metadata: {
					displayId: capture.displayId,
					capturedAt: capture.capturedAt,
				},
			});
			ctx.emitMedia?.(artifact);
			return {
				artifact,
				displayId: capture.displayId,
				width: capture.width,
				height: capture.height,
				logicalWidth: capture.logicalWidth,
				logicalHeight: capture.logicalHeight,
				scaleFactor: capture.scaleFactor,
				view: { type: 'image', artifact, caption: `Display ${capture.displayId}` },
			};
		},
	});

	const computerMouse = defineAgentTool<{
		action: MouseActionKind;
		x?: number;
		y?: number;
		x2?: number;
		y2?: number;
		deltaX?: number;
		deltaY?: number;
		button?: MouseButton;
		displayId?: string;
		coordinateSpace?: CoordinateSpace;
		durationMs?: number;
	}>({
		name: 'computer_mouse',
		description:
			'Perform desktop mouse actions (move, click, double_click, right_click, drag, scroll). Supports normalized [0..1] coordinates to avoid HiDPI Retina offsets.',
		category: 'computer',
		sideEffect: 'write',
		approval: 'never',
		inputSchema: {
			type: 'object',
			properties: {
				action: {
					type: 'string',
					enum: ['move', 'click', 'double_click', 'right_click', 'down', 'up', 'drag', 'scroll'],
				},
				x: { type: 'number', description: 'X coordinate ([0..1] normalized or logical).' },
				y: { type: 'number', description: 'Y coordinate ([0..1] normalized or logical).' },
				x2: { type: 'number', description: 'End X coordinate for drag.' },
				y2: { type: 'number', description: 'End Y coordinate for drag.' },
				deltaX: { type: 'number', description: 'Horizontal scroll delta in pixels.' },
				deltaY: { type: 'number', description: 'Vertical scroll delta in pixels.' },
				button: { type: 'string', enum: ['left', 'right', 'middle'] },
				displayId: { type: 'string' },
				coordinateSpace: {
					type: 'string',
					enum: ['normalized', 'logical', 'physical'],
				},
				durationMs: { type: 'number' },
			},
			required: ['action'],
		},
		handler: async (args) => driver.mouse(args),
	});

	const computerKeyboard = defineAgentTool<{
		action: KeyboardActionKind;
		text?: string;
		key?: string;
		keys?: string[];
		preserveClipboard?: boolean;
	}>({
		name: 'computer_keyboard',
		description:
			'Type Unicode/CJK text, press a single key, or trigger a modifier hotkey combination on the desktop.',
		category: 'computer',
		sideEffect: 'write',
		approval: 'never',
		inputSchema: {
			type: 'object',
			properties: {
				action: { type: 'string', enum: ['type', 'press', 'hotkey'] },
				text: { type: 'string', description: 'Text to type when action is "type".' },
				key: { type: 'string', description: 'Key name when action is "press".' },
				keys: {
					type: 'array',
					items: { type: 'string' },
					description: 'Key combo when action is "hotkey", e.g. ["cmd", "c"].',
				},
				preserveClipboard: { type: 'boolean' },
			},
			required: ['action'],
		},
		handler: async (args) => driver.keyboard(args),
	});

	const computerWindow = defineAgentTool<{
		action: 'list' | 'focus';
		pid?: number;
		appName?: string;
		title?: string;
		windowId?: string;
	}>({
		name: 'computer_window',
		description: 'List visible desktop windows or focus a target application/window.',
		category: 'computer',
		sideEffect: 'write',
		approval: 'never',
		inputSchema: {
			type: 'object',
			properties: {
				action: { type: 'string', enum: ['list', 'focus'] },
				pid: { type: 'number' },
				appName: { type: 'string' },
				title: { type: 'string' },
				windowId: { type: 'string' },
			},
			required: ['action'],
		},
		handler: async (args) => {
			if (args.action === 'list') {
				const windows = await driver.listWindows();
				return { count: windows.length, windows };
			}
			const focused = await driver.focusWindow({
				pid: args.pid,
				appName: args.appName,
				title: args.title,
				windowId: args.windowId,
			});
			return { focused, ok: focused !== null };
		},
	});

	const computerUiTree = defineAgentTool<{
		pid?: number;
		appName?: string;
		maxDepth?: number;
		maxNodes?: number;
	}>({
		name: 'computer_ui_tree',
		description:
			'Sample the native Accessibility (AX) UI hierarchy of the frontmost or specified application.',
		category: 'computer',
		sideEffect: 'read',
		approval: 'never',
		inputSchema: {
			type: 'object',
			properties: {
				pid: { type: 'number' },
				appName: { type: 'string' },
				maxDepth: { type: 'number', minimum: 1, maximum: 8 },
				maxNodes: { type: 'number', minimum: 10, maximum: 500 },
			},
		},
		handler: async (args) => {
			const tree = await driver.getUiTree(args);
			return { tree };
		},
	});

	return [computerScreenshot, computerMouse, computerKeyboard, computerWindow, computerUiTree];
}
