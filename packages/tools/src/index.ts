import { BrowserToolPack, type BrowserToolPackOptions } from './browser/index.js';
import {
	ComputerToolPack,
	createDefaultDesktopDriver,
	type DesktopDriver,
} from './computer/index.js';
import { LocalArtifactStore } from './core/artifact-store.js';
import type { ArtifactStore, ToolPack } from './core/types.js';
import { SkydiveToolPack } from './skydive/index.js';

export * from './core/index.js';
export * from './browser/index.js';
export * from './computer/index.js';
export * from './skydive/index.js';

export interface CreateBuiltinToolPacksOptions {
	artifactsDir?: string;
	artifactStore?: ArtifactStore;
	desktopDriver?: DesktopDriver;
	browser?: BrowserToolPackOptions;
}

/**
 * Creates all built-in ToolPacks (`browser`, `computer`, `skydive`) sharing a single
 * ArtifactStore and DesktopDriver instance.
 */
export function createBuiltinToolPacks(options: CreateBuiltinToolPacksOptions = {}): {
	artifactStore: ArtifactStore;
	desktopDriver: DesktopDriver;
	browser: BrowserToolPack;
	computer: ComputerToolPack;
	skydive: SkydiveToolPack;
	packs: ToolPack[];
} {
	const artifactStore =
		options.artifactStore ?? new LocalArtifactStore({ artifactsDir: options.artifactsDir });
	const desktopDriver = options.desktopDriver ?? createDefaultDesktopDriver();

	const browser = new BrowserToolPack({
		...options.browser,
		artifactStore,
	});
	const computer = new ComputerToolPack({
		driver: desktopDriver,
		artifactStore,
	});
	const skydive = new SkydiveToolPack({
		driver: desktopDriver,
		artifactStore,
	});

	return {
		artifactStore,
		desktopDriver,
		browser,
		computer,
		skydive,
		packs: [browser, computer, skydive],
	};
}
