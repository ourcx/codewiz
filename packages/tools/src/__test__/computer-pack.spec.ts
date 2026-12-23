import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	ComputerToolPack,
	type DesktopDriver,
	MacOSDesktopDriver,
	resolveMacKeySpec,
} from '../computer/index.js';
import { LocalArtifactStore } from '../core/artifact-store.js';
import type { ToolArtifact, ToolCtx } from '../core/types.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codewiz-comp-test-'));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe('ComputerToolPack (mock driver)', () => {
	it('exposes all 5 desktop tools and persists screenshots to ArtifactStore', async () => {
		const dir = await makeTempDir();
		const store = new LocalArtifactStore({ artifactsDir: dir });

		const mockDriver: DesktopDriver = {
			platform: 'mock',
			getDisplays: vi.fn(async () => [
				{
					displayId: '1',
					index: 1,
					primary: true,
					logicalWidth: 1440,
					logicalHeight: 900,
					physicalWidth: 2880,
					physicalHeight: 1800,
					scaleFactor: 2,
				},
			]),
			captureScreen: vi.fn(async () => ({
				buffer: Buffer.from('jpeg-image-data'),
				mimeType: 'image/jpeg' as const,
				width: 1280,
				height: 800,
				logicalWidth: 1440,
				logicalHeight: 900,
				scaleFactor: 2,
				displayId: '1',
				capturedAt: Date.now(),
			})),
			mouse: vi.fn(async (input) => ({
				ok: true,
				action: input.action,
				logicalPoint: { x: 720, y: 450 },
				normalizedPoint: { x: 0.5, y: 0.5 },
				displayId: '1',
				scaleFactor: 2,
			})),
			keyboard: vi.fn(async (input) => ({
				ok: true,
				action: input.action,
				detail: input.text ?? input.key ?? input.keys?.join('+'),
			})),
			listWindows: vi.fn(async () => [
				{
					id: '100:0',
					pid: 100,
					appName: 'CodeWiz',
					title: 'Workspace',
					focused: true,
				},
			]),
			focusWindow: vi.fn(async () => ({
				id: '100:0',
				pid: 100,
				appName: 'CodeWiz',
				title: 'Workspace',
				focused: true,
			})),
			getUiTree: vi.fn(async () => ({
				role: 'AXApplication',
				name: 'CodeWiz',
				children: [{ role: 'AXWindow', title: 'Workspace' }],
			})),
			healthCheck: vi.fn(async () => ({
				ok: true,
				status: 'ready' as const,
				checkedAt: Date.now(),
			})),
		};

		const pack = new ComputerToolPack({ driver: mockDriver, artifactStore: store });
		const tools = Object.fromEntries(pack.list().map((t) => [t.name, t]));
		expect(Object.keys(tools).sort()).toEqual([
			'computer_keyboard',
			'computer_mouse',
			'computer_screenshot',
			'computer_ui_tree',
			'computer_window',
		]);

		const emitted: ToolArtifact[] = [];
		const ctx: ToolCtx = {
			signal: new AbortController().signal,
			artifactStore: store,
			emitMedia: (art) => emitted.push(art),
		};

		const shot = (await tools.computer_screenshot.handler({ maxWidth: 1280 }, ctx)) as {
			artifact: ToolArtifact;
			scaleFactor: number;
		};
		expect(shot.artifact.kind).toBe('image');
		expect(shot.scaleFactor).toBe(2);
		expect(emitted).toHaveLength(1);

		await tools.computer_mouse.handler({ action: 'click', x: 0.5, y: 0.5 }, ctx);
		expect(mockDriver.mouse).toHaveBeenCalledWith({ action: 'click', x: 0.5, y: 0.5 });

		await tools.computer_keyboard.handler({ action: 'type', text: '你好世界' }, ctx);
		expect(mockDriver.keyboard).toHaveBeenCalledWith({ action: 'type', text: '你好世界' });

		const winList = (await tools.computer_window.handler({ action: 'list' }, ctx)) as {
			count: number;
		};
		expect(winList.count).toBe(1);

		const winFocus = (await tools.computer_window.handler(
			{ action: 'focus', appName: 'CodeWiz' },
			ctx,
		)) as { ok: boolean };
		expect(winFocus.ok).toBe(true);

		const treeRes = (await tools.computer_ui_tree.handler({ maxDepth: 3 }, ctx)) as {
			tree: { role: string };
		};
		expect(treeRes.tree.role).toBe('AXApplication');
	});
});

describe('MacOSDesktopDriver command invocation (mock runner)', () => {
	it('resolves macOS keycodes and modifier bitmasks', () => {
		expect(resolveMacKeySpec(['cmd', 'shift', 'p'])).toEqual({
			keyCode: 35,
			flags: 0x00100000 | 0x00020000,
		});
		expect(resolveMacKeySpec(['enter'])).toEqual({ keyCode: 36, flags: 0 });
		expect(() => resolveMacKeySpec(['cmd'])).toThrow(/No non-modifier key/);
	});

	it('uses screencapture + sips for captureScreen and pbcopy + Cmd+V with clipboard restore for Unicode typing', async () => {
		const dir = await makeTempDir();
		const commands: Array<{ cmd: string; args: string[]; input?: string }> = [];

		const driver = new MacOSDesktopDriver({
			tempDir: dir,
			runner: async (cmd, args, opts) => {
				commands.push({ cmd, args, input: opts?.input });

				if (cmd === 'osascript' && args.join(' ').includes('NSScreen.screens')) {
					return {
						stdout: JSON.stringify([
							{
								displayId: '1',
								index: 1,
								primary: true,
								logicalWidth: 1440,
								logicalHeight: 900,
								physicalWidth: 2880,
								physicalHeight: 1800,
								scaleFactor: 2,
								originX: 0,
								originY: 0,
							},
						]),
						stderr: '',
					};
				}

				if (cmd === 'screencapture') {
					const outFile = args[args.length - 1];
					await fs.writeFile(outFile, Buffer.from('mock-jpeg-bytes'));
					return { stdout: '', stderr: '' };
				}

				if (cmd === 'sips' && args.includes('-g')) {
					return {
						stdout: '  pixelWidth: 2880\n  pixelHeight: 1800\n',
						stderr: '',
					};
				}

				if (cmd === 'pbpaste') {
					return { stdout: 'previous-clip', stderr: '' };
				}

				return { stdout: 'ok', stderr: '' };
			},
		});

		const capture = await driver.captureScreen({ maxWidth: 1280, quality: 75 });
		expect(capture.buffer.toString()).toBe('mock-jpeg-bytes');
		expect(capture.scaleFactor).toBe(2);
		expect(commands.some((c) => c.cmd === 'screencapture' && c.args.includes('-x'))).toBe(true);
		expect(commands.some((c) => c.cmd === 'sips' && c.args.includes('--resampleWidth'))).toBe(true);

		const typed = await driver.keyboard({ action: 'type', text: '中文测试 🚀' });
		expect(typed.ok).toBe(true);
		const pbcopyCalls = commands.filter((c) => c.cmd === 'pbcopy');
		expect(pbcopyCalls).toHaveLength(2);
		expect(pbcopyCalls[0].input).toBe('中文测试 🚀');
		expect(pbcopyCalls[1].input).toBe('previous-clip');
	});
});
