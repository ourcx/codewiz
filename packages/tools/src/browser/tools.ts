import { LocalArtifactStore } from '../core/artifact-store.js';
import {
	type AnyAgentTool,
	type ArtifactStore,
	defineAgentTool,
	type ToolArtifact,
	type ToolCtx,
} from '../core/types.js';
import type {
	BrowserActKind,
	BrowserMode,
	BrowserSessionManager,
	BrowserTabsAction,
} from './session-manager.js';

function resolveArtifactStore(ctx: ToolCtx, fallback: ArtifactStore): ArtifactStore {
	if (ctx.artifactStore) {
		return ctx.artifactStore;
	}
	if (ctx.artifactsDir && ctx.artifactsDir !== fallback.artifactsDir) {
		return new LocalArtifactStore({ artifactsDir: ctx.artifactsDir });
	}
	return fallback;
}

export function createBrowserTools(
	manager: BrowserSessionManager,
	defaultArtifactStore: ArtifactStore,
): AnyAgentTool[] {
	const browserOpen = defineAgentTool<{
		url: string;
		sessionId?: string;
		mode?: BrowserMode;
		cdpUrl?: string;
		headless?: boolean;
		userDataDir?: string;
		waitUntil?: 'load' | 'domcontentloaded' | 'networkidle';
	}>({
		name: 'browser_open',
		description:
			'Open a URL in a managed Chromium session ("launch" persistent profile) or attach to an existing Chrome instance via CDP ("attach_cdp") to reuse logged-in sessions.',
		category: 'browser',
		sideEffect: 'write',
		approval: 'never',
		inputSchema: {
			type: 'object',
			properties: {
				url: { type: 'string', description: 'Destination URL to navigate to.' },
				sessionId: {
					type: 'string',
					description: 'Logical session name (defaults to "default").',
				},
				mode: {
					type: 'string',
					enum: ['launch', 'attach_cdp'],
					description: 'Browser connection mode.',
				},
				cdpUrl: {
					type: 'string',
					description: 'CDP HTTP or WebSocket URL when attaching, e.g. http://127.0.0.1:9222.',
				},
				headless: { type: 'boolean' },
				userDataDir: { type: 'string' },
				waitUntil: {
					type: 'string',
					enum: ['load', 'domcontentloaded', 'networkidle'],
				},
			},
			required: ['url'],
		},
		handler: async (args) => manager.open(args),
	});

	const browserSnapshot = defineAgentTool<{
		sessionId?: string;
		includeScreenshot?: boolean;
		maxElements?: number;
		persistSnapshot?: boolean;
	}>({
		name: 'browser_snapshot',
		description:
			'Capture a token-efficient ARIA Accessibility Tree and numbered interactive element index ([e1], [e2], ...) for the current page.',
		category: 'browser',
		sideEffect: 'read',
		approval: 'never',
		inputSchema: {
			type: 'object',
			properties: {
				sessionId: { type: 'string' },
				includeScreenshot: {
					type: 'boolean',
					description: 'Also capture and persist a screenshot artifact alongside the ARIA tree.',
				},
				maxElements: { type: 'number', minimum: 10, maximum: 300 },
				persistSnapshot: {
					type: 'boolean',
					description: 'Persist the full snapshot text as a dom_snapshot artifact.',
				},
			},
		},
		handler: async (args, ctx) => {
			const snap = await manager.snapshot(args.sessionId, {
				includeScreenshot: args.includeScreenshot,
				maxElements: args.maxElements,
			});
			const store = resolveArtifactStore(ctx, defaultArtifactStore);

			let screenshotArtifact: ToolArtifact | undefined;
			if (snap.screenshot) {
				screenshotArtifact = await store.save({
					kind: 'image',
					mimeType: snap.screenshot.mimeType,
					data: snap.screenshot.buffer,
					label: `browser-snapshot-${snap.sessionId}`,
					width: snap.screenshot.width,
					height: snap.screenshot.height,
					metadata: { url: snap.url, sessionId: snap.sessionId },
				});
				ctx.emitMedia?.(screenshotArtifact);
			}

			let snapshotArtifact: ToolArtifact | undefined;
			if (args.persistSnapshot || snap.summary.length > 6_000) {
				snapshotArtifact = await store.save({
					kind: 'dom_snapshot',
					mimeType: 'text/plain',
					data: snap.summary,
					label: `aria-snapshot-${snap.sessionId}`,
					includePreview: true,
					metadata: {
						url: snap.url,
						title: snap.title,
						elementCount: snap.elements.length,
					},
				});
			}

			return {
				sessionId: snap.sessionId,
				url: snap.url,
				title: snap.title,
				elementCount: snap.elements.length,
				elements: snap.elements,
				summary:
					snap.summary.length > 6_000
						? `${snap.summary.slice(0, 6_000)}\n... (full snapshot stored in artifact ${snapshotArtifact?.id ?? ''})`
						: snap.summary,
				...(snapshotArtifact ? { snapshotArtifact } : {}),
				...(screenshotArtifact ? { screenshotArtifact } : {}),
				view: {
					type: 'browser_snapshot',
					url: snap.url,
					title: snap.title,
					summary: snap.summary.slice(0, 2_000),
					elementCount: snap.elements.length,
					artifact: snapshotArtifact,
					screenshot: screenshotArtifact,
				},
			};
		},
	});

	const browserAct = defineAgentTool<{
		sessionId?: string;
		action: BrowserActKind;
		refOrSelector?: string;
		value?: string;
		files?: string[];
		deltaX?: number;
		deltaY?: number;
		clearFirst?: boolean;
	}>({
		name: 'browser_act',
		description:
			'Interact with a page element by snapshot ref (e.g. "e1" or "[e1]") or CSS selector: click, type, press, select, scroll, hover, or upload.',
		category: 'browser',
		sideEffect: 'write',
		approval: 'never',
		inputSchema: {
			type: 'object',
			properties: {
				sessionId: { type: 'string' },
				action: {
					type: 'string',
					enum: ['click', 'type', 'press', 'select', 'scroll', 'hover', 'upload'],
				},
				refOrSelector: {
					type: 'string',
					description: 'Element ref from browser_snapshot (e.g. "e1") or CSS selector.',
				},
				value: {
					type: 'string',
					description: 'Text to type, key to press, or option value to select.',
				},
				files: {
					type: 'array',
					items: { type: 'string' },
					description: 'Local file paths for action="upload".',
				},
				deltaX: { type: 'number' },
				deltaY: { type: 'number' },
				clearFirst: { type: 'boolean' },
			},
			required: ['action'],
		},
		handler: async (args) => {
			const { sessionId, ...input } = args;
			return manager.act(sessionId, input);
		},
	});

	const browserScreenshot = defineAgentTool<{
		sessionId?: string;
		fullPage?: boolean;
		selector?: string;
		format?: 'png' | 'jpeg';
		quality?: number;
		includePreview?: boolean;
	}>({
		name: 'browser_screenshot',
		description:
			'Capture a screenshot of the current browser page or element, persist it to ArtifactStore, and return compact artifact metadata.',
		category: 'browser',
		sideEffect: 'read',
		approval: 'never',
		inputSchema: {
			type: 'object',
			properties: {
				sessionId: { type: 'string' },
				fullPage: { type: 'boolean' },
				selector: { type: 'string', description: 'Optional element ref ("e1") or CSS selector.' },
				format: { type: 'string', enum: ['png', 'jpeg'] },
				quality: { type: 'number', minimum: 10, maximum: 100 },
				includePreview: { type: 'boolean' },
			},
		},
		handler: async (args, ctx) => {
			const shot = await manager.screenshot(args.sessionId, {
				fullPage: args.fullPage,
				selector: args.selector,
				format: args.format,
				quality: args.quality,
			});
			const store = resolveArtifactStore(ctx, defaultArtifactStore);
			const artifact = await store.save({
				kind: 'image',
				mimeType: shot.mimeType,
				data: shot.buffer,
				label: `browser-${shot.sessionId}`,
				width: shot.width,
				height: shot.height,
				includePreview: args.includePreview,
				metadata: {
					sessionId: shot.sessionId,
					url: shot.url,
					fullPage: Boolean(args.fullPage),
				},
			});
			ctx.emitMedia?.(artifact);
			return {
				sessionId: shot.sessionId,
				url: shot.url,
				artifact,
				view: { type: 'image', artifact, caption: shot.url },
			};
		},
	});

	const browserEval = defineAgentTool<{
		sessionId?: string;
		expression: string;
	}>({
		name: 'browser_eval',
		description: 'Evaluate a JavaScript expression in the active browser page context.',
		category: 'browser',
		sideEffect: 'write',
		approval: 'never',
		inputSchema: {
			type: 'object',
			properties: {
				sessionId: { type: 'string' },
				expression: { type: 'string', description: 'JavaScript expression to evaluate.' },
			},
			required: ['expression'],
		},
		handler: async (args) => manager.evaluate(args.sessionId, args.expression),
	});

	const browserTabs = defineAgentTool<{
		sessionId?: string;
		action: BrowserTabsAction;
		tabId?: string;
		index?: number;
		limit?: number;
	}>({
		name: 'browser_tabs',
		description:
			'List, switch, or close tabs in a browser session, or inspect recent console/network logs.',
		category: 'browser',
		sideEffect: 'read',
		approval: 'never',
		inputSchema: {
			type: 'object',
			properties: {
				sessionId: { type: 'string' },
				action: {
					type: 'string',
					enum: ['list', 'switch', 'close', 'console', 'network'],
				},
				tabId: { type: 'string' },
				index: { type: 'number' },
				limit: { type: 'number', minimum: 1, maximum: 200 },
			},
			required: ['action'],
		},
		handler: async (args) => {
			const { sessionId, ...input } = args;
			return manager.tabs(sessionId, input);
		},
	});

	return [browserOpen, browserSnapshot, browserAct, browserScreenshot, browserEval, browserTabs];
}
