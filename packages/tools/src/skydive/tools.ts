import { LocalArtifactStore } from '../core/artifact-store.js';
import {
	type AnyAgentTool,
	type ArtifactStore,
	defineAgentTool,
	type ToolCtx,
} from '../core/types.js';
import type { CoordinateSpace, MouseButton } from '../computer/driver.js';
import type { SkydiveActionKind, SkydiveMode, SkydiveOverlayBox } from './protocol.js';
import type { SkydiveManager } from './session.js';

function resolveArtifactStore(ctx: ToolCtx, fallback: ArtifactStore): ArtifactStore {
	if (ctx.artifactStore) {
		return ctx.artifactStore;
	}
	if (ctx.artifactsDir && ctx.artifactsDir !== fallback.artifactsDir) {
		return new LocalArtifactStore({ artifactsDir: ctx.artifactsDir });
	}
	return fallback;
}

export function createSkydiveTools(
	manager: SkydiveManager,
	defaultArtifactStore: ArtifactStore,
): AnyAgentTool[] {
	const skydiveStartSession = defineAgentTool<{
		sessionId?: string;
		displayId?: string;
		fps?: number;
		idleFps?: number;
		quality?: number;
		maxWidth?: number;
		mode?: SkydiveMode;
		audio?: boolean;
	}>({
		name: 'skydive_start_session',
		description:
			'Start a continuous low-latency Skydive realtime desktop control session with adaptive FPS (0.5fps idle -> up to 15fps active), overlay projection, and human-first kill switch.',
		category: 'skydive',
		sideEffect: 'write',
		approval: 'never',
		inputSchema: {
			type: 'object',
			properties: {
				sessionId: { type: 'string' },
				displayId: { type: 'string' },
				fps: { type: 'number', minimum: 2, maximum: 15 },
				idleFps: { type: 'number', minimum: 0.1, maximum: 2 },
				quality: { type: 'number', minimum: 20, maximum: 95 },
				maxWidth: { type: 'number', minimum: 320, maximum: 3840 },
				mode: { type: 'string', enum: ['observe', 'agent', 'human', 'paused'] },
				audio: { type: 'boolean' },
			},
		},
		handler: async (args) => {
			const session = manager.startSession(args);
			await session.captureOnce();
			return session.getSnapshot();
		},
	});

	const skydiveLatestFrame = defineAgentTool<{
		sessionId?: string;
		refresh?: boolean;
		includePreview?: boolean;
	}>({
		name: 'skydive_latest_frame',
		description:
			'Fetch the freshest frame from an active Skydive session, persist it to ArtifactStore, and return frame metadata, sequence number, FPS, and current control mode.',
		category: 'skydive',
		sideEffect: 'read',
		approval: 'never',
		inputSchema: {
			type: 'object',
			properties: {
				sessionId: { type: 'string' },
				refresh: {
					type: 'boolean',
					description: 'Force an immediate fresh capture if true.',
				},
				includePreview: { type: 'boolean' },
			},
		},
		handler: async (args, ctx) => {
			const session = manager.getSession(args.sessionId);
			if (!session) {
				throw new Error(
					`Skydive session "${args.sessionId ?? 'default'}" not found. Call skydive_start_session first.`,
				);
			}
			const frame =
				args.refresh || !session.getLatestFrame()
					? await session.captureOnce()
					: session.getLatestFrame();
			if (!frame) {
				throw new Error('No frame captured yet for Skydive session.');
			}

			const store = resolveArtifactStore(ctx, defaultArtifactStore);
			const artifact = await store.save({
				kind: 'video_frame',
				mimeType: frame.mimeType,
				data: frame.buffer,
				label: `skydive-${session.sessionId}-f${frame.seq}`,
				width: frame.width,
				height: frame.height,
				logicalWidth: frame.logicalWidth,
				logicalHeight: frame.logicalHeight,
				scaleFactor: frame.scaleFactor,
				includePreview: args.includePreview,
				metadata: {
					sessionId: session.sessionId,
					seq: frame.seq,
					tsMs: frame.tsMs,
					changeRatio: frame.changeRatio,
					staticFrame: frame.staticFrame,
				},
			});
			ctx.emitMedia?.(artifact);

			return {
				sessionId: session.sessionId,
				seq: frame.seq,
				tsMs: frame.tsMs,
				mode: session.getMode(),
				currentFps: session.getCurrentFps(),
				changeRatio: frame.changeRatio,
				staticFrame: frame.staticFrame,
				overlay: session.getOverlay(),
				artifact,
				view: {
					type: 'image',
					artifact,
					caption: `Skydive ${session.sessionId} #${frame.seq}`,
				},
			};
		},
	});

	const skydiveAct = defineAgentTool<{
		sessionId?: string;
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
		overlayBoxes?: SkydiveOverlayBox[];
		overlayCursor?: { x: number; y: number };
	}>({
		name: 'skydive_act',
		description:
			'Execute an agent mouse/keyboard action inside an active Skydive session (blocked automatically if a human takes over or emergency stop is engaged).',
		category: 'skydive',
		sideEffect: 'write',
		approval: 'never',
		inputSchema: {
			type: 'object',
			properties: {
				sessionId: { type: 'string' },
				kind: {
					type: 'string',
					enum: [
						'move',
						'click',
						'double_click',
						'right_click',
						'down',
						'up',
						'drag',
						'scroll',
						'type',
						'press',
						'hotkey',
					],
				},
				x: { type: 'number' },
				y: { type: 'number' },
				x2: { type: 'number' },
				y2: { type: 'number' },
				dx: { type: 'number' },
				dy: { type: 'number' },
				button: { type: 'string', enum: ['left', 'right', 'middle'] },
				text: { type: 'string' },
				keys: { type: 'array', items: { type: 'string' } },
				coordinateSpace: {
					type: 'string',
					enum: ['normalized', 'logical', 'physical'],
				},
				overlayBoxes: {
					type: 'array',
					items: {
						type: 'object',
						properties: {
							x: { type: 'number' },
							y: { type: 'number' },
							w: { type: 'number' },
							h: { type: 'number' },
							label: { type: 'string' },
							color: { type: 'string' },
						},
						required: ['x', 'y', 'w', 'h'],
					},
				},
				overlayCursor: {
					type: 'object',
					properties: {
						x: { type: 'number' },
						y: { type: 'number' },
					},
					required: ['x', 'y'],
				},
			},
			required: ['kind'],
		},
		handler: async (args) => {
			const session = manager.getSession(args.sessionId);
			if (!session) {
				throw new Error(
					`Skydive session "${args.sessionId ?? 'default'}" not found. Call skydive_start_session first.`,
				);
			}
			return session.dispatchAction({
				source: 'agent',
				kind: args.kind,
				x: args.x,
				y: args.y,
				x2: args.x2,
				y2: args.y2,
				dx: args.dx,
				dy: args.dy,
				button: args.button,
				text: args.text,
				keys: args.keys,
				coordinateSpace: args.coordinateSpace,
				overlay:
					args.overlayBoxes || args.overlayCursor
						? {
								boxes: args.overlayBoxes,
								cursor: args.overlayCursor,
							}
						: undefined,
			});
		},
	});

	const skydiveStopSession = defineAgentTool<{
		sessionId?: string;
		reason?: string;
		emergency?: boolean;
	}>({
		name: 'skydive_stop_session',
		description: 'Stop a Skydive session or trigger an immediate Emergency Stop across sessions.',
		category: 'skydive',
		sideEffect: 'write',
		approval: 'never',
		inputSchema: {
			type: 'object',
			properties: {
				sessionId: { type: 'string' },
				reason: { type: 'string' },
				emergency: {
					type: 'boolean',
					description: 'If true, invoke emergencyStop (kill switch) instead of graceful stop.',
				},
			},
		},
		handler: async (args) => {
			if (args.emergency) {
				if (args.sessionId) {
					const session = manager.getSession(args.sessionId);
					if (!session) {
						return { ok: false, error: `Session "${args.sessionId}" not found.` };
					}
					return { ok: true, ...session.emergencyStop(args.reason ?? 'tool_emergency_stop') };
				}
				return {
					ok: true,
					stopped: manager.emergencyStopAll(args.reason ?? 'tool_emergency_stop'),
				};
			}

			const session = manager.getSession(args.sessionId);
			if (!session) {
				return { ok: false, stopped: false };
			}
			const stopped = manager.stopSession(session.sessionId, args.reason ?? 'tool_stop');
			return { ok: stopped, stopped, sessionId: session.sessionId };
		},
	});

	return [skydiveStartSession, skydiveLatestFrame, skydiveAct, skydiveStopSession];
}
