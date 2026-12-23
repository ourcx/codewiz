import { LocalArtifactStore } from '../core/artifact-store.js';
import type { AnyAgentTool, ArtifactStore, ToolPack, ToolPackHealth } from '../core/types.js';
import { type DesktopDriver, UnsupportedDesktopDriver } from './driver.js';
import { MacOSDesktopDriver } from './macos-driver.js';
import { createComputerTools } from './tools.js';

export * from './driver.js';
export * from './macos-driver.js';
export * from './tools.js';

export interface ComputerToolPackOptions {
	driver?: DesktopDriver;
	artifactStore?: ArtifactStore;
	artifactsDir?: string;
}

export function createDefaultDesktopDriver(): DesktopDriver {
	if (process.platform === 'darwin') {
		return new MacOSDesktopDriver();
	}
	return new UnsupportedDesktopDriver(process.platform);
}

/**
 * Built-in Computer Use ToolPack exposing screenshot, mouse, keyboard, window, and AX UI tree tools.
 */
export class ComputerToolPack implements ToolPack {
	public readonly id = 'computer';
	public readonly name = 'Computer Use';

	private readonly driver: DesktopDriver;
	private readonly artifactStore: ArtifactStore;
	private readonly tools: AnyAgentTool[];

	constructor(options: ComputerToolPackOptions = {}) {
		this.driver = options.driver ?? createDefaultDesktopDriver();
		this.artifactStore =
			options.artifactStore ?? new LocalArtifactStore({ artifactsDir: options.artifactsDir });
		this.tools = createComputerTools(this.driver, this.artifactStore);
	}

	getDriver(): DesktopDriver {
		return this.driver;
	}

	async init(): Promise<void> {
		// Lazy initialization; warm display metrics probe on macOS is optional.
	}

	async dispose(): Promise<void> {
		await this.driver.dispose?.();
	}

	async healthCheck(): Promise<ToolPackHealth> {
		return this.driver.healthCheck();
	}

	list(): AnyAgentTool[] {
		return this.tools;
	}
}
