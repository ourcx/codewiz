import { LocalArtifactStore } from '../core/artifact-store.js';
import type { AnyAgentTool, ArtifactStore, ToolPack, ToolPackHealth } from '../core/types.js';
import { BrowserSessionManager, type BrowserSessionManagerOptions } from './session-manager.js';
import { createBrowserTools } from './tools.js';

export * from './cdp-client.js';
export * from './session-manager.js';
export * from './tools.js';

export interface BrowserToolPackOptions extends BrowserSessionManagerOptions {
	sessionManager?: BrowserSessionManager;
	artifactStore?: ArtifactStore;
	artifactsDir?: string;
}

/**
 * Built-in Browser Use ToolPack (`browser_open`, `browser_snapshot`, `browser_act`,
 * `browser_screenshot`, `browser_eval`, `browser_tabs`).
 */
export class BrowserToolPack implements ToolPack {
	public readonly id = 'browser';
	public readonly name = 'Browser Use';

	private readonly sessionManager: BrowserSessionManager;
	private readonly artifactStore: ArtifactStore;
	private readonly tools: AnyAgentTool[];

	constructor(options: BrowserToolPackOptions = {}) {
		this.sessionManager = options.sessionManager ?? new BrowserSessionManager(options);
		this.artifactStore =
			options.artifactStore ?? new LocalArtifactStore({ artifactsDir: options.artifactsDir });
		this.tools = createBrowserTools(this.sessionManager, this.artifactStore);
	}

	getSessionManager(): BrowserSessionManager {
		return this.sessionManager;
	}

	async init(): Promise<void> {
		// Sessions are launched/attached lazily on first browser_open call.
	}

	async dispose(): Promise<void> {
		await this.sessionManager.dispose();
	}

	async healthCheck(): Promise<ToolPackHealth> {
		const info = await this.sessionManager.checkAvailability();
		const ok = info.playwrightAvailable || info.cdpFallbackAvailable;
		return {
			ok,
			status: info.playwrightAvailable
				? 'ready'
				: info.cdpFallbackAvailable
					? 'degraded'
					: 'unavailable',
			message: info.playwrightAvailable
				? `playwright-core ready (${info.playwrightPath ?? 'resolved'}).`
				: info.cdpFallbackAvailable
					? 'playwright-core not found; attach_cdp raw WebSocket fallback available.'
					: 'Neither playwright-core nor WebSocket CDP fallback is available.',
			details: info,
			checkedAt: Date.now(),
		};
	}

	list(): AnyAgentTool[] {
		return this.tools;
	}
}
