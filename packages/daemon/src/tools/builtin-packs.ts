import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ToolArtifact, ToolCategory, ToolPackHealth } from '@codewiz/shared';
import {
	createBuiltinToolPacks,
	type AnyAgentTool,
	type ArtifactStore,
	type DesktopDriver,
	type SkydiveActionMessage,
	type SkydiveCapturedFrame,
	type SkydiveControlMessage,
	type SkydiveManager,
	type SkydiveMode,
	type SkydiveOverlayState,
	type SkydiveSession,
	type SkydiveSessionOptions,
	type ToolPack,
} from '@codewiz/tools';
import type { SkydiveGatewayAdapter } from '../gateway/server.js';
import type { DaemonAgentTool } from '../swarm/swarm-tools.js';

export interface DaemonBuiltinToolsOptions {
	artifactsDir: string;
	workspaceRoot: string;
	desktopDriver?: DesktopDriver;
	onBinaryFrame?: (sessionId: string, frameBuffer: Buffer) => void;
	onSkydiveEvent?: (type: string, payload: Record<string, unknown>) => void;
}

export function normalizeSkydiveKeys(input: Record<string, unknown>): string[] | undefined {
	const explicitKeys = Array.isArray(input.keys)
		? input.keys.filter((k): k is string => typeof k === 'string' && Boolean(k))
		: [];
	if (explicitKeys.length > 0) {
		return explicitKeys;
	}
	const modifiers = Array.isArray(input.modifiers)
		? input.modifiers.filter((m): m is string => typeof m === 'string' && Boolean(m))
		: [];
	const singleKey = typeof input.key === 'string' && input.key ? input.key : undefined;
	const combined = [...modifiers, ...(singleKey ? [singleKey] : [])];
	return combined.length > 0 ? combined : undefined;
}

export class DaemonBuiltinTools {
	private readonly artifactStore: ArtifactStore;
	private readonly skydiveManager: SkydiveManager;
	private readonly packs: ToolPack[];
	private adaptedTools: DaemonAgentTool[] = [];
	private readonly boundSessions = new Set<string>();
	private cachedHealth: ToolPackHealth[] = [];

	public constructor(private readonly options: DaemonBuiltinToolsOptions) {
		const builtin = createBuiltinToolPacks({
			artifactsDir: options.artifactsDir,
			desktopDriver: options.desktopDriver,
		});
		this.artifactStore = builtin.artifactStore;
		this.skydiveManager = builtin.skydive.getManager();
		this.packs = builtin.packs;
	}

	public async init(): Promise<void> {
		const collected: DaemonAgentTool[] = [];
		for (const pack of this.packs) {
			await Promise.resolve(pack.init()).catch(() => undefined);
			const tools = await Promise.resolve(pack.list());
			for (const tool of tools) {
				collected.push(this.adaptTool(tool));
			}
		}
		this.adaptedTools = collected;
		await this.refreshHealth();
	}

	public getTools(): DaemonAgentTool[] {
		return this.adaptedTools;
	}

	public getHealth(): ToolPackHealth[] {
		return this.cachedHealth;
	}

	public async refreshHealth(): Promise<ToolPackHealth[]> {
		const now = Date.now();
		this.cachedHealth = await Promise.all(
			this.packs.map(async (pack): Promise<ToolPackHealth> => {
				const tools = await Promise.resolve(pack.list()).catch(() => []);
				const label = pack.name ?? pack.id;
				try {
					const h = await pack.healthCheck();
					return {
						id: pack.id,
						label,
						status: h.status,
						toolCount: tools.length,
						reason: h.message,
						checkedAt: h.checkedAt || now,
					};
				} catch (error) {
					return {
						id: pack.id,
						label,
						status: 'unavailable',
						toolCount: tools.length,
						reason: error instanceof Error ? error.message : String(error),
						checkedAt: now,
					};
				}
			}),
		);
		return this.cachedHealth;
	}

	public listArtifacts(): ToolArtifact[] {
		return this.artifactStore.list().map((item) => ({
			id: item.id,
			kind:
				item.kind === 'image' || item.kind === 'video_frame'
					? 'image'
					: item.kind === 'dom_snapshot'
						? 'dom_snapshot'
						: item.kind === 'json'
							? 'json'
							: 'file',
			label: item.label ?? item.id,
			mimeType: item.mimeType,
			path: item.path,
			bytes: item.sizeBytes,
			sha256: item.sha256,
			width: item.width,
			height: item.height,
			previewText: item.previewText,
			createdAt: item.createdAt,
		}));
	}

	public async readArtifactFile(
		artifactId: string,
	): Promise<{ buffer: Buffer; mimeType: string } | undefined> {
		const meta = this.artifactStore.get(artifactId);
		if (!meta) {
			return undefined;
		}
		try {
			const buffer = await fs.readFile(meta.path);
			return { buffer, mimeType: meta.mimeType };
		} catch {
			return undefined;
		}
	}

	public createSkydiveAdapter(): SkydiveGatewayAdapter {
		const bindSessionEvents = (session: SkydiveSession) => {
			if (this.boundSessions.has(session.sessionId)) {
				return;
			}
			this.boundSessions.add(session.sessionId);
			session.on('frame', (frame: SkydiveCapturedFrame) => {
				this.options.onBinaryFrame?.(session.sessionId, Buffer.from(frame.encodedFrame));
			});
			session.on('overlay', (overlay: SkydiveOverlayState) => {
				this.options.onSkydiveEvent?.('skydive.overlay', {
					sessionId: session.sessionId,
					overlay,
				});
			});
			session.on('mode', (info: { mode: SkydiveMode; reason?: string }) => {
				this.options.onSkydiveEvent?.('skydive.mode', {
					sessionId: session.sessionId,
					...info,
				});
			});
			session.on('emergency_stop', (info: Record<string, unknown>) => {
				this.options.onSkydiveEvent?.('skydive.emergency_stop', {
					sessionId: session.sessionId,
					...info,
				});
			});
			session.on('stopped', () => {
				this.boundSessions.delete(session.sessionId);
				this.options.onSkydiveEvent?.('skydive.stopped', {
					sessionId: session.sessionId,
				});
			});
		};

		const resolveSession = (sessionId?: string): SkydiveSession | undefined => {
			const session = this.skydiveManager.getSession(sessionId);
			if (session) {
				bindSessionEvents(session);
			}
			return session;
		};

		return {
			startSession: async (input) => {
				const opts: SkydiveSessionOptions = {
					sessionId: typeof input.sessionId === 'string' ? input.sessionId : undefined,
					displayId: typeof input.displayId === 'string' ? input.displayId : undefined,
					fps: typeof input.fps === 'number' ? input.fps : undefined,
					quality: typeof input.quality === 'number' ? input.quality : undefined,
					maxWidth: typeof input.maxWidth === 'number' ? input.maxWidth : undefined,
					mode:
						input.mode === 'observe' ||
						input.mode === 'agent' ||
						input.mode === 'human' ||
						input.mode === 'paused'
							? input.mode
							: 'observe',
					audio: input.audio === true,
					requireAck: input.requireAck === true,
					autoStart: input.autoStart !== false,
				};
				const session = this.skydiveManager.startSession(opts);
				bindSessionEvents(session);
				return session.getSnapshot();
			},
			sendAction: async (input) => {
				const sessionId = typeof input.sessionId === 'string' ? input.sessionId : undefined;
				const session = resolveSession(sessionId);
				if (!session) {
					throw new Error(`找不到活跃 Skydive 会话：${sessionId ?? 'default'}`);
				}
				if (typeof input.type === 'string' && input.type.startsWith('skydive.')) {
					return session.handleControlMessage(input as unknown as SkydiveControlMessage);
				}
				const actionMsg: SkydiveActionMessage = {
					type: 'skydive.action',
					seq: typeof input.seq === 'number' ? input.seq : undefined,
					source: input.source === 'agent' ? 'agent' : 'human',
					kind: (typeof input.kind === 'string'
						? input.kind
						: 'click') as SkydiveActionMessage['kind'],
					x: typeof input.x === 'number' ? input.x : undefined,
					y: typeof input.y === 'number' ? input.y : undefined,
					dx: typeof input.dx === 'number' ? input.dx : undefined,
					dy: typeof input.dy === 'number' ? input.dy : undefined,
					button:
						input.button === 'left' || input.button === 'right' || input.button === 'middle'
							? input.button
							: undefined,
					text: typeof input.text === 'string' ? input.text : undefined,
					keys: normalizeSkydiveKeys(input),
				};
				return session.dispatchAction(actionMsg);
			},
			setMode: async (sessionId, mode, reason) => {
				const session = resolveSession(sessionId);
				if (!session) {
					throw new Error(`找不到活跃 Skydive 会话：${sessionId ?? 'default'}`);
				}
				const updated = session.setMode(mode, reason ?? 'gateway');
				return { sessionId: session.sessionId, mode: updated, snapshot: session.getSnapshot() };
			},
			stopSession: async (sessionId) => {
				if (sessionId) {
					const stopped = this.skydiveManager.stopSession(sessionId, 'gateway_stop');
					return { stopped, sessionId };
				}
				const all = this.skydiveManager.listSessions();
				for (const item of all) {
					this.skydiveManager.stopSession(item.sessionId, 'gateway_stop');
				}
				return { stopped: true, count: all.length };
			},
			emergencyStop: async (sessionId) => {
				if (sessionId) {
					const session = resolveSession(sessionId);
					if (session) {
						const res = session.emergencyStop('gateway_emergency_stop', 'paused');
						return { stopped: true, sessionId: session.sessionId, ...res };
					}
				}
				const results = this.skydiveManager.emergencyStopAll('gateway_emergency_stop', 'paused');
				return { stopped: true, sessionId, sessions: results };
			},
			getStateSnapshot: () => {
				const sessions = this.skydiveManager.listSessions();
				const primary = sessions[0];
				if (!primary) {
					return {
						active: false,
						mode: 'observe',
						fps: 5,
						quality: 70,
						sourceKind: 'desktop',
						overlays: [],
					};
				}
				return {
					sessionId: primary.sessionId,
					active: primary.running,
					mode: primary.mode,
					fps: primary.activeFps,
					quality: 70,
					displayId: primary.displayId,
					sourceKind: 'desktop',
					overlays: primary.overlay?.boxes ?? [],
					cursor: primary.overlay?.cursor,
				};
			},
		};
	}

	public async dispose(): Promise<void> {
		for (const pack of this.packs) {
			await Promise.resolve(pack.dispose()).catch(() => undefined);
		}
		this.boundSessions.clear();
	}

	private adaptTool(tool: AnyAgentTool): DaemonAgentTool {
		return {
			type: 'function',
			name: tool.name,
			description: tool.description ?? tool.name,
			category: (tool.category as ToolCategory) || 'builtin',
			sideEffect: tool.sideEffect,
			approval: tool.approval ?? 'never',
			inputSchema: tool.inputSchema as unknown as Record<string, unknown>,
			handler: async (args, ctx) => {
				const controller = new AbortController();
				const result = await tool.handler(args, {
					signal: controller.signal,
					artifactsDir: this.options.artifactsDir,
					artifactStore: this.artifactStore,
					metadata: {
						cwd: ctx?.cwd ?? path.resolve(this.options.workspaceRoot),
						caller: ctx?.caller,
					},
				});
				return result;
			},
		};
	}
}
