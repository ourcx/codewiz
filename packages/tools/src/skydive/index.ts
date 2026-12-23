import { createDefaultDesktopDriver, type DesktopDriver } from '../computer/index.js';
import { LocalArtifactStore } from '../core/artifact-store.js';
import type { AnyAgentTool, ArtifactStore, ToolPack, ToolPackHealth } from '../core/types.js';
import { SkydiveManager } from './session.js';
import { createSkydiveTools } from './tools.js';

export * from './protocol.js';
export * from './session.js';
export * from './tools.js';

export interface SkydiveToolPackOptions {
	driver?: DesktopDriver;
	manager?: SkydiveManager;
	artifactStore?: ArtifactStore;
	artifactsDir?: string;
}

/**
 * Built-in Skydive Realtime Desktop Control ToolPack.
 */
export class SkydiveToolPack implements ToolPack {
	public readonly id = 'skydive';
	public readonly name = 'Skydive Realtime Desktop Control';

	private readonly driver: DesktopDriver;
	private readonly manager: SkydiveManager;
	private readonly artifactStore: ArtifactStore;
	private readonly tools: AnyAgentTool[];

	constructor(options: SkydiveToolPackOptions = {}) {
		this.driver = options.driver ?? createDefaultDesktopDriver();
		this.manager = options.manager ?? new SkydiveManager(this.driver);
		this.artifactStore =
			options.artifactStore ?? new LocalArtifactStore({ artifactsDir: options.artifactsDir });
		this.tools = createSkydiveTools(this.manager, this.artifactStore);
	}

	getManager(): SkydiveManager {
		return this.manager;
	}

	async init(): Promise<void> {
		// Sessions start on demand via skydive_start_session or WS Gateway.
	}

	async dispose(): Promise<void> {
		this.manager.dispose();
	}

	async healthCheck(): Promise<ToolPackHealth> {
		const driverHealth = await this.driver.healthCheck();
		return {
			...driverHealth,
			details: {
				...driverHealth.details,
				activeSessions: this.manager.listSessions().length,
			},
		};
	}

	list(): AnyAgentTool[] {
		return this.tools;
	}
}
