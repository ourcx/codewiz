import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	BrowserSessionManager,
	type BrowserSessionDriver,
	BrowserToolPack,
	formatBrowserSnapshotSummary,
	normalizeElementRef,
} from '../browser/index.js';
import { LocalArtifactStore } from '../core/artifact-store.js';
import type { ToolArtifact, ToolCtx } from '../core/types.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codewiz-browser-test-'));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

function createMockBrowserDriver(mode: 'launch' | 'attach_cdp' = 'launch'): {
	driver: BrowserSessionDriver;
	disposed: () => boolean;
} {
	let isDisposed = false;
	let currentUrl = 'about:blank';
	let activeTabId = 'tab_1';
	const refMap = new Map<string, string>();
	const tabsList = [
		{ id: 'tab_1', index: 0, title: 'Login', url: 'https://example.com/login', active: true },
		{ id: 'tab_2', index: 1, title: 'Docs', url: 'https://example.com/docs', active: false },
	];

	const driver: BrowserSessionDriver = {
		engine: 'mock',
		mode,
		async open(url) {
			currentUrl = url;
			tabsList[0].url = url;
			return { url, title: 'Login', tabId: activeTabId };
		},
		async snapshot(options) {
			const elements = [
				{
					ref: 'e1',
					role: 'textbox',
					name: 'Email',
					tag: 'input',
					selector: '[data-cw-ref="e1"]',
					placeholder: 'you@example.com',
				},
				{
					ref: 'e2',
					role: 'button',
					name: 'Sign in',
					tag: 'button',
					selector: '[data-cw-ref="e2"]',
				},
			];
			refMap.clear();
			for (const el of elements) {
				refMap.set(el.ref, el.selector);
			}
			const ariaTree = '- main:\n  - textbox "Email"\n  - button "Sign in"';
			const summary = formatBrowserSnapshotSummary({
				url: currentUrl,
				title: 'Login',
				elements,
				ariaTree,
			});
			return {
				url: currentUrl,
				title: 'Login',
				ariaTree,
				elements,
				summary,
				screenshot: options?.includeScreenshot
					? { buffer: Buffer.from('snap-jpeg'), mimeType: 'image/jpeg', width: 1280, height: 800 }
					: undefined,
			};
		},
		async act(input) {
			const ref = input.refOrSelector ? normalizeElementRef(input.refOrSelector) : null;
			const resolved = ref ? refMap.get(ref) : input.refOrSelector;
			if (ref && !resolved) {
				throw new Error(`Unknown ref ${ref}`);
			}
			return {
				ok: true,
				action: input.action,
				target: input.refOrSelector,
				resolvedSelector: resolved,
				url: currentUrl,
			};
		},
		async screenshot() {
			return {
				buffer: Buffer.from('browser-shot-png'),
				mimeType: 'image/png',
				width: 1280,
				height: 800,
				url: currentUrl,
			};
		},
		async evaluate(expression) {
			return { value: `eval:${expression}`, url: currentUrl };
		},
		async tabs(input) {
			if (input.action === 'console') {
				return {
					action: 'console',
					console: [{ level: 'info', text: 'App mounted', timestamp: 1 }],
				};
			}
			if (input.action === 'network') {
				return {
					action: 'network',
					network: [
						{ url: 'https://api.example.com/me', method: 'GET', status: 200, timestamp: 2 },
					],
				};
			}
			if (input.action === 'switch' && input.tabId) {
				activeTabId = input.tabId;
				for (const t of tabsList) {
					t.active = t.id === activeTabId;
				}
			}
			return { action: input.action, tabs: tabsList, activeTabId };
		},
		async dispose() {
			isDisposed = true;
		},
	};

	return { driver, disposed: () => isDisposed };
}

describe('BrowserToolPack & BrowserSessionManager', () => {
	it('normalizes [e1] and e1 element references', () => {
		expect(normalizeElementRef('[e12]')).toBe('e12');
		expect(normalizeElementRef('E3')).toBe('e3');
		expect(normalizeElementRef('#submit-btn')).toBeNull();
	});

	it('runs full browser_open -> browser_snapshot -> browser_act -> browser_screenshot -> browser_eval -> browser_tabs flow', async () => {
		const dir = await makeTempDir();
		const store = new LocalArtifactStore({ artifactsDir: dir });
		const mock = createMockBrowserDriver('attach_cdp');

		const pack = new BrowserToolPack({
			artifactStore: store,
			driverFactory: async () => mock.driver,
		});
		const tools = Object.fromEntries(pack.list().map((t) => [t.name, t]));
		expect(Object.keys(tools).sort()).toEqual([
			'browser_act',
			'browser_eval',
			'browser_open',
			'browser_screenshot',
			'browser_snapshot',
			'browser_tabs',
		]);

		const emitted: ToolArtifact[] = [];
		const ctx: ToolCtx = {
			signal: new AbortController().signal,
			artifactStore: store,
			emitMedia: (art) => emitted.push(art),
		};

		const opened = (await tools.browser_open.handler(
			{ url: 'https://example.com/login', mode: 'attach_cdp' },
			ctx,
		)) as { mode: string; url: string };
		expect(opened.mode).toBe('attach_cdp');
		expect(opened.url).toBe('https://example.com/login');

		const snap = (await tools.browser_snapshot.handler({ includeScreenshot: true }, ctx)) as {
			elementCount: number;
			summary: string;
			screenshotArtifact?: ToolArtifact;
		};
		expect(snap.elementCount).toBe(2);
		expect(snap.summary).toContain('[e1] textbox "Email"');
		expect(snap.summary).toContain('[e2] button "Sign in"');
		expect(snap.screenshotArtifact?.kind).toBe('image');

		const typed = (await tools.browser_act.handler(
			{ action: 'type', refOrSelector: '[e1]', value: 'dev@codewiz.ai' },
			ctx,
		)) as { ok: boolean; resolvedSelector?: string };
		expect(typed.ok).toBe(true);
		expect(typed.resolvedSelector).toBe('[data-cw-ref="e1"]');

		const clicked = (await tools.browser_act.handler(
			{ action: 'click', refOrSelector: 'e2' },
			ctx,
		)) as { ok: boolean; resolvedSelector?: string };
		expect(clicked.ok).toBe(true);
		expect(clicked.resolvedSelector).toBe('[data-cw-ref="e2"]');

		const shot = (await tools.browser_screenshot.handler({ format: 'png' }, ctx)) as {
			artifact: ToolArtifact;
		};
		expect(shot.artifact.mimeType).toBe('image/png');
		expect(emitted).toHaveLength(2);

		const evaluated = (await tools.browser_eval.handler({ expression: 'document.title' }, ctx)) as {
			value: string;
		};
		expect(evaluated.value).toBe('eval:document.title');

		const switched = (await tools.browser_tabs.handler(
			{ action: 'switch', tabId: 'tab_2' },
			ctx,
		)) as { activeTabId: string };
		expect(switched.activeTabId).toBe('tab_2');

		const logs = (await tools.browser_tabs.handler({ action: 'console' }, ctx)) as {
			console: Array<{ text: string }>;
		};
		expect(logs.console[0].text).toBe('App mounted');

		const net = (await tools.browser_tabs.handler({ action: 'network' }, ctx)) as {
			network: Array<{ status: number }>;
		};
		expect(net.network[0].status).toBe(200);

		await pack.dispose();
		expect(mock.disposed()).toBe(true);
	});

	it('reaps idle sessions past TTL and gives clear error when playwright-core is missing in launch mode', async () => {
		const disposeSpy = vi.fn(async () => {});
		const manager = new BrowserSessionManager({
			idleTtlMs: 100,
			driverFactory: async () => ({
				...createMockBrowserDriver('launch').driver,
				dispose: disposeSpy,
			}),
		});

		await manager.open({ url: 'https://example.com', sessionId: 'ephemeral' });
		expect(manager.listSessionIds()).toEqual(['ephemeral']);

		const reaped = await manager.reapIdleSessions(Date.now() + 500);
		expect(reaped).toEqual(['ephemeral']);
		expect(disposeSpy).toHaveBeenCalledTimes(1);
		expect(manager.listSessionIds()).toEqual([]);
		await manager.dispose();

		const missingPwManager = new BrowserSessionManager({
			playwrightLoader: async () => null,
		});
		await expect(
			missingPwManager.open({ url: 'https://example.com', mode: 'launch' }),
		).rejects.toThrow(/playwright-core could not be resolved/i);
		await missingPwManager.dispose();
	});
});
