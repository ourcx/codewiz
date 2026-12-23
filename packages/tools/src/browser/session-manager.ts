import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { activateCdpTarget, CdpConnection, closeCdpTarget, listCdpTargets } from './cdp-client.js';

export type BrowserMode = 'launch' | 'attach_cdp';

export type BrowserActKind = 'click' | 'type' | 'press' | 'select' | 'scroll' | 'hover' | 'upload';

export type BrowserTabsAction = 'list' | 'switch' | 'close' | 'console' | 'network';

export interface BrowserInteractiveElement {
	ref: string;
	role: string;
	name: string;
	tag: string;
	selector: string;
	value?: string;
	placeholder?: string;
	disabled?: boolean;
	href?: string;
	rect?: { x: number; y: number; width: number; height: number };
}

export interface BrowserConsoleEntry {
	level: string;
	text: string;
	timestamp: number;
}

export interface BrowserNetworkEntry {
	url: string;
	method: string;
	status?: number;
	resourceType?: string;
	timestamp: number;
}

export interface BrowserTabInfo {
	id: string;
	index: number;
	title: string;
	url: string;
	active: boolean;
}

export interface BrowserOpenOptions {
	url: string;
	sessionId?: string;
	mode?: BrowserMode;
	cdpUrl?: string;
	headless?: boolean;
	userDataDir?: string;
	waitUntil?: 'load' | 'domcontentloaded' | 'networkidle';
}

export interface BrowserOpenResult {
	sessionId: string;
	mode: BrowserMode;
	engine: 'playwright' | 'cdp' | 'mock';
	url: string;
	title: string;
	tabId: string;
}

export interface BrowserSnapshotResult {
	sessionId: string;
	url: string;
	title: string;
	ariaTree: string;
	elements: BrowserInteractiveElement[];
	/** Compact LLM-friendly text combining header + numbered `[eN]` controls + ARIA tree. */
	summary: string;
	screenshot?: {
		buffer: Buffer;
		mimeType: 'image/png' | 'image/jpeg';
		width?: number;
		height?: number;
	};
}

export interface BrowserActInput {
	action: BrowserActKind;
	refOrSelector?: string;
	value?: string;
	files?: string[];
	deltaX?: number;
	deltaY?: number;
	clearFirst?: boolean;
}

export interface BrowserActResult {
	ok: boolean;
	sessionId: string;
	action: BrowserActKind;
	target?: string;
	resolvedSelector?: string;
	url?: string;
	detail?: string;
}

export interface BrowserScreenshotOptions {
	fullPage?: boolean;
	selector?: string;
	format?: 'png' | 'jpeg';
	quality?: number;
}

export interface BrowserScreenshotResult {
	sessionId: string;
	buffer: Buffer;
	mimeType: 'image/png' | 'image/jpeg';
	width?: number;
	height?: number;
	url: string;
}

export interface BrowserTabsInput {
	action: BrowserTabsAction;
	tabId?: string;
	index?: number;
	limit?: number;
}

export interface BrowserTabsResult {
	sessionId: string;
	action: BrowserTabsAction;
	tabs?: BrowserTabInfo[];
	activeTabId?: string;
	console?: BrowserConsoleEntry[];
	network?: BrowserNetworkEntry[];
}

/**
 * Abstract driver representing a single browser session (Playwright, raw CDP fallback, or test mock).
 */
export interface BrowserSessionDriver {
	readonly engine: 'playwright' | 'cdp' | 'mock';
	readonly mode: BrowserMode;
	open(
		url: string,
		waitUntil?: 'load' | 'domcontentloaded' | 'networkidle',
	): Promise<{
		url: string;
		title: string;
		tabId: string;
	}>;
	snapshot(options?: {
		includeScreenshot?: boolean;
		maxElements?: number;
	}): Promise<Omit<BrowserSnapshotResult, 'sessionId'>>;
	act(input: BrowserActInput): Promise<Omit<BrowserActResult, 'sessionId'>>;
	screenshot(
		options?: BrowserScreenshotOptions,
	): Promise<Omit<BrowserScreenshotResult, 'sessionId'>>;
	evaluate(expression: string): Promise<{ value: unknown; url: string }>;
	tabs(input: BrowserTabsInput): Promise<Omit<BrowserTabsResult, 'sessionId'>>;
	dispose(): Promise<void>;
}

export interface BrowserSessionManagerOptions {
	defaultMode?: BrowserMode;
	defaultCdpUrl?: string;
	defaultUserDataDir?: string;
	defaultHeadless?: boolean;
	idleTtlMs?: number;
	reapIntervalMs?: number;
	playwrightPath?: string;
	/** Custom loader for testing or custom runtime resolution. */
	playwrightLoader?: () => Promise<PlaywrightCoreModule | null>;
	/** Custom driver factory for testing without a real browser. */
	driverFactory?: (
		sessionId: string,
		options: {
			mode: BrowserMode;
			cdpUrl: string;
			userDataDir: string;
			headless: boolean;
		},
	) => Promise<BrowserSessionDriver>;
}

/** Minimal structural surface of `playwright-core` used by this manager. */
export interface PlaywrightCoreModule {
	chromium: {
		launchPersistentContext(userDataDir: string, options?: Record<string, unknown>): Promise<any>;
		connectOverCDP(endpointURL: string, options?: Record<string, unknown>): Promise<any>;
	};
}

let cachedGlobalNpmRoot: string | null | undefined;

function getGlobalNpmRoot(): string | null {
	if (cachedGlobalNpmRoot !== undefined) {
		return cachedGlobalNpmRoot;
	}
	try {
		const out = execFileSync('npm', ['root', '-g'], {
			encoding: 'utf8',
			timeout: 3_000,
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
		cachedGlobalNpmRoot = out || null;
	} catch {
		cachedGlobalNpmRoot = null;
	}
	return cachedGlobalNpmRoot;
}

/**
 * Resolves `playwright-core` dynamically from:
 * 1. Explicit `playwrightPath` or `CODEWIZ_PLAYWRIGHT_PATH`
 * 2. Local project `node_modules` via `createRequire`
 * 3. Node installation's global `lib/node_modules/playwright-core`
 * 4. `NODE_PATH` entries and `npm root -g`
 */
export async function resolvePlaywrightCore(
	explicitPath?: string,
): Promise<{ module: PlaywrightCoreModule; resolvedFrom: string } | null> {
	const candidates: string[] = [];

	const envPath = explicitPath ?? process.env.CODEWIZ_PLAYWRIGHT_PATH;
	if (envPath) {
		candidates.push(envPath);
	}

	try {
		const req = createRequire(import.meta.url);
		candidates.push(req.resolve('playwright-core'));
	} catch {
		// Not installed in local workspace node_modules
	}

	// Sibling global node_modules next to the active Node binary (nvm / volta / fnm / homebrew)
	const nodeGlobalRoot = path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules');
	candidates.push(path.join(nodeGlobalRoot, 'playwright-core', 'index.mjs'));
	candidates.push(path.join(nodeGlobalRoot, 'playwright-core', 'index.js'));

	if (process.env.NODE_PATH) {
		for (const dir of process.env.NODE_PATH.split(path.delimiter)) {
			if (!dir) {
				continue;
			}
			candidates.push(path.join(dir, 'playwright-core', 'index.mjs'));
			candidates.push(path.join(dir, 'playwright-core', 'index.js'));
		}
	}

	const npmRoot = getGlobalNpmRoot();
	if (npmRoot) {
		candidates.push(path.join(npmRoot, 'playwright-core', 'index.mjs'));
		candidates.push(path.join(npmRoot, 'playwright-core', 'index.js'));
	}

	const seen = new Set<string>();
	for (const candidate of candidates) {
		const normalized = path.resolve(candidate);
		if (seen.has(normalized)) {
			continue;
		}
		seen.add(normalized);
		if (!fs.existsSync(normalized)) {
			continue;
		}
		try {
			const stat = fs.statSync(normalized);
			const entryFile = stat.isDirectory()
				? fs.existsSync(path.join(normalized, 'index.mjs'))
					? path.join(normalized, 'index.mjs')
					: path.join(normalized, 'index.js')
				: normalized;
			const imported = (await import(pathToFileURL(entryFile).href)) as Record<string, unknown>;
			const mod = (imported.chromium ? imported : imported.default) as
				PlaywrightCoreModule | undefined;
			if (mod && mod.chromium) {
				return { module: mod, resolvedFrom: entryFile };
			}
		} catch {
			// Try next candidate
		}
	}

	return null;
}

/**
 * Normalizes element references like `[e1]` or `e1` into canonical `e1`.
 */
export function normalizeElementRef(refOrSelector: string): string | null {
	const trimmed = refOrSelector.trim();
	const match = trimmed.match(/^\[?(e\d+)\]?$/i);
	return match ? match[1].toLowerCase() : null;
}

/**
 * Builds a concise LLM-friendly snapshot summary combining numbered `[eN]` interactive elements
 * with the ARIA Accessibility Tree.
 */
export function formatBrowserSnapshotSummary(params: {
	url: string;
	title: string;
	elements: BrowserInteractiveElement[];
	ariaTree: string;
}): string {
	const lines: string[] = [
		`Page: ${params.title || '(untitled)'}`,
		`URL: ${params.url}`,
		'',
		`Interactive Elements (${params.elements.length}):`,
	];

	for (const el of params.elements) {
		const attrs: string[] = [];
		if (el.value) {
			attrs.push(`value=${JSON.stringify(el.value)}`);
		}
		if (el.placeholder) {
			attrs.push(`placeholder=${JSON.stringify(el.placeholder)}`);
		}
		if (el.href) {
			attrs.push(`href=${JSON.stringify(el.href)}`);
		}
		if (el.disabled) {
			attrs.push('disabled');
		}
		const namePart = el.name ? ` ${JSON.stringify(el.name)}` : '';
		const attrPart = attrs.length > 0 ? ` (${attrs.join(', ')})` : '';
		lines.push(`[${el.ref}] ${el.role}${namePart}${attrPart}`);
	}

	if (params.ariaTree.trim()) {
		lines.push('', 'Accessibility Tree:', params.ariaTree.trim());
	}

	return lines.join('\n');
}

/**
 * Browser-side script that discovers visible interactive elements and tags them with a stable
 * `data-cw-ref="eN"` attribute so subsequent `browser_act` calls target them reliably.
 */
const EXTRACT_INTERACTIVE_ELEMENTS_FN = `(maxElements) => {
	const selector = [
		'a[href]',
		'button',
		'input',
		'textarea',
		'select',
		'[role="button"]',
		'[role="link"]',
		'[role="textbox"]',
		'[role="combobox"]',
		'[role="checkbox"]',
		'[role="radio"]',
		'[role="tab"]',
		'[role="menuitem"]',
		'[contenteditable="true"]'
	].join(',');

	const nodes = Array.from(document.querySelectorAll(selector));
	const results = [];
	let idx = 1;

	for (const el of nodes) {
		if (results.length >= maxElements) break;
		const rect = el.getBoundingClientRect();
		const style = window.getComputedStyle(el);
		if (
			style.visibility === 'hidden' ||
			style.display === 'none' ||
			(rect.width < 2 && rect.height < 2)
		) {
			continue;
		}
		const ref = 'e' + idx++;
		el.setAttribute('data-cw-ref', ref);
		const tag = el.tagName.toLowerCase();
		const explicitRole = el.getAttribute('role');
		const inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
		const role = explicitRole || (
			tag === 'a' ? 'link' :
			tag === 'button' ? 'button' :
			tag === 'textarea' ? 'textbox' :
			tag === 'select' ? 'combobox' :
			tag === 'input' ? (inputType === 'checkbox' ? 'checkbox' : inputType === 'radio' ? 'radio' : inputType === 'submit' || inputType === 'button' ? 'button' : 'textbox') :
			tag
		);
		const ariaLabel = el.getAttribute('aria-label') || '';
		const titleAttr = el.getAttribute('title') || '';
		const innerText = (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
		const placeholder = el.getAttribute('placeholder') || '';
		const name = (ariaLabel || innerText || placeholder || titleAttr || el.getAttribute('name') || '').trim();
		const value = ('value' in el && typeof el.value === 'string' && inputType !== 'password')
			? el.value.slice(0, 80)
			: undefined;

		results.push({
			ref,
			role,
			name,
			tag,
			selector: '[data-cw-ref="' + ref + '"]',
			value: value || undefined,
			placeholder: placeholder || undefined,
			disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true') || undefined,
			href: tag === 'a' ? (el.getAttribute('href') || undefined) : undefined,
			rect: {
				x: Math.round(rect.x),
				y: Math.round(rect.y),
				width: Math.round(rect.width),
				height: Math.round(rect.height)
			}
		});
	}
	return results;
}`;

function formatLegacyAccessibilityNode(node: any, depth = 0, maxDepth = 6): string[] {
	if (!node || depth > maxDepth) {
		return [];
	}
	const indent = '  '.repeat(depth);
	const role = node.role ?? 'generic';
	const name = node.name ? ` ${JSON.stringify(String(node.name).slice(0, 100))}` : '';
	const val =
		node.value !== undefined && node.value !== ''
			? ` value=${JSON.stringify(String(node.value).slice(0, 60))}`
			: '';
	const lines = [`${indent}- ${role}${name}${val}`];
	if (Array.isArray(node.children)) {
		for (const child of node.children) {
			lines.push(...formatLegacyAccessibilityNode(child, depth + 1, maxDepth));
		}
	}
	return lines;
}

class PlaywrightSessionDriver implements BrowserSessionDriver {
	public readonly engine = 'playwright' as const;
	private activePage: any;
	private readonly refSelectors = new Map<string, string>();
	private readonly consoleLogs: BrowserConsoleEntry[] = [];
	private readonly networkLogs: BrowserNetworkEntry[] = [];
	private readonly instrumentedPages = new WeakSet<object>();
	private readonly pageIds = new WeakMap<object, string>();
	private nextTabIndex = 1;

	constructor(
		public readonly mode: BrowserMode,
		private readonly context: any,
		private readonly browserToClose?: any,
	) {
		const existingPages: any[] = this.context.pages?.() ?? [];
		for (const page of existingPages) {
			this.instrumentPage(page);
		}
		this.activePage = existingPages[0];
	}

	private getPageId(page: any): string {
		let id = this.pageIds.get(page);
		if (!id) {
			id = `tab_${this.nextTabIndex++}`;
			this.pageIds.set(page, id);
		}
		return id;
	}

	private instrumentPage(page: any): void {
		if (!page || this.instrumentedPages.has(page)) {
			return;
		}
		this.instrumentedPages.add(page);
		this.getPageId(page);

		page.on?.('console', (msg: any) => {
			this.consoleLogs.push({
				level: String(msg.type?.() ?? 'log'),
				text: String(msg.text?.() ?? ''),
				timestamp: Date.now(),
			});
			if (this.consoleLogs.length > 200) {
				this.consoleLogs.shift();
			}
		});

		page.on?.('response', (res: any) => {
			const req = res.request?.();
			this.networkLogs.push({
				url: String(res.url?.() ?? ''),
				method: String(req?.method?.() ?? 'GET'),
				status: Number(res.status?.() ?? 0),
				resourceType: req?.resourceType?.() ? String(req.resourceType()) : undefined,
				timestamp: Date.now(),
			});
			if (this.networkLogs.length > 200) {
				this.networkLogs.shift();
			}
		});
	}

	private async ensurePage(): Promise<any> {
		const pages: any[] = this.context.pages?.() ?? [];
		if (this.activePage && !this.activePage.isClosed?.()) {
			return this.activePage;
		}
		if (pages.length > 0) {
			this.activePage = pages[0];
			this.instrumentPage(this.activePage);
			return this.activePage;
		}
		this.activePage = await this.context.newPage();
		this.instrumentPage(this.activePage);
		return this.activePage;
	}

	async open(
		url: string,
		waitUntil: 'load' | 'domcontentloaded' | 'networkidle' = 'domcontentloaded',
	) {
		const page = await this.ensurePage();
		await page.goto(url, { waitUntil, timeout: 30_000 });
		return {
			url: String(page.url()),
			title: String(await page.title()),
			tabId: this.getPageId(page),
		};
	}

	async snapshot(options?: { includeScreenshot?: boolean; maxElements?: number }) {
		const page = await this.ensurePage();
		const maxElements = options?.maxElements ?? 80;
		const elements = (await page.evaluate(
			new Function(`return (${EXTRACT_INTERACTIVE_ELEMENTS_FN});`)(),
			maxElements,
		)) as BrowserInteractiveElement[];

		this.refSelectors.clear();
		for (const el of elements) {
			this.refSelectors.set(el.ref, el.selector);
		}

		let ariaTree = '';
		try {
			const bodyLocator = page.locator?.('body');
			if (bodyLocator && typeof bodyLocator.ariaSnapshot === 'function') {
				ariaTree = String(await bodyLocator.ariaSnapshot());
			} else if (page.accessibility && typeof page.accessibility.snapshot === 'function') {
				const rawTree = await page.accessibility.snapshot({ interestingOnly: true });
				ariaTree = formatLegacyAccessibilityNode(rawTree).join('\n');
			}
		} catch {
			ariaTree = '';
		}

		if (ariaTree.length > 8_000) {
			ariaTree = `${ariaTree.slice(0, 8_000)}\n... (truncated)`;
		}

		const url = String(page.url());
		const title = String(await page.title());
		const summary = formatBrowserSnapshotSummary({ url, title, elements, ariaTree });

		let screenshot: BrowserSnapshotResult['screenshot'];
		if (options?.includeScreenshot) {
			const buffer = (await page.screenshot({ type: 'jpeg', quality: 70 })) as Buffer;
			const viewport = page.viewportSize?.();
			screenshot = {
				buffer,
				mimeType: 'image/jpeg',
				width: viewport?.width,
				height: viewport?.height,
			};
		}

		return { url, title, ariaTree, elements, summary, screenshot };
	}

	private resolveTargetSelector(refOrSelector?: string): string | undefined {
		if (!refOrSelector) {
			return undefined;
		}
		const ref = normalizeElementRef(refOrSelector);
		if (ref) {
			const mapped = this.refSelectors.get(ref);
			if (!mapped) {
				throw new Error(
					`Element ref "[${ref}]" not found in latest snapshot. Run browser_snapshot first.`,
				);
			}
			return mapped;
		}
		return refOrSelector;
	}

	async act(input: BrowserActInput): Promise<Omit<BrowserActResult, 'sessionId'>> {
		const page = await this.ensurePage();
		const selector = this.resolveTargetSelector(input.refOrSelector);

		switch (input.action) {
			case 'click': {
				if (!selector) {
					throw new Error('browser_act(click) requires refOrSelector.');
				}
				await page.locator(selector).first().click({ timeout: 10_000 });
				return {
					ok: true,
					action: 'click',
					target: input.refOrSelector,
					resolvedSelector: selector,
					url: String(page.url()),
				};
			}
			case 'hover': {
				if (!selector) {
					throw new Error('browser_act(hover) requires refOrSelector.');
				}
				await page.locator(selector).first().hover({ timeout: 10_000 });
				return {
					ok: true,
					action: 'hover',
					target: input.refOrSelector,
					resolvedSelector: selector,
					url: String(page.url()),
				};
			}
			case 'type': {
				const text = input.value ?? '';
				if (selector) {
					const loc = page.locator(selector).first();
					if (input.clearFirst !== false) {
						await loc.fill(text, { timeout: 10_000 });
					} else {
						await loc.click({ timeout: 10_000 });
						await page.keyboard.type(text);
					}
				} else {
					await page.keyboard.type(text);
				}
				return {
					ok: true,
					action: 'type',
					target: input.refOrSelector,
					resolvedSelector: selector,
					url: String(page.url()),
					detail: `typed ${text.length} chars`,
				};
			}
			case 'press': {
				const key = input.value;
				if (!key) {
					throw new Error('browser_act(press) requires value (key name).');
				}
				if (selector) {
					await page.locator(selector).first().press(key, { timeout: 10_000 });
				} else {
					await page.keyboard.press(key);
				}
				return {
					ok: true,
					action: 'press',
					target: input.refOrSelector,
					resolvedSelector: selector,
					url: String(page.url()),
					detail: key,
				};
			}
			case 'select': {
				if (!selector || input.value === undefined) {
					throw new Error('browser_act(select) requires refOrSelector and value.');
				}
				await page.locator(selector).first().selectOption(input.value, { timeout: 10_000 });
				return {
					ok: true,
					action: 'select',
					target: input.refOrSelector,
					resolvedSelector: selector,
					url: String(page.url()),
					detail: input.value,
				};
			}
			case 'scroll': {
				const dx = input.deltaX ?? 0;
				const dy = input.deltaY ?? 500;
				if (selector) {
					await page
						.locator(selector)
						.first()
						.evaluate(
							(el: Element, coords: { dx: number; dy: number }) => {
								el.scrollBy(coords.dx, coords.dy);
							},
							{ dx, dy },
						);
				} else {
					await page.mouse.wheel(dx, dy);
				}
				return {
					ok: true,
					action: 'scroll',
					target: input.refOrSelector,
					resolvedSelector: selector,
					url: String(page.url()),
					detail: `scroll(${dx}, ${dy})`,
				};
			}
			case 'upload': {
				if (!selector || !input.files || input.files.length === 0) {
					throw new Error('browser_act(upload) requires refOrSelector and files.');
				}
				await page.locator(selector).first().setInputFiles(input.files, { timeout: 10_000 });
				return {
					ok: true,
					action: 'upload',
					target: input.refOrSelector,
					resolvedSelector: selector,
					url: String(page.url()),
					detail: `uploaded ${input.files.length} file(s)`,
				};
			}
		}
	}

	async screenshot(options: BrowserScreenshotOptions = {}) {
		const page = await this.ensurePage();
		const format = options.format ?? 'jpeg';
		const mimeType: 'image/png' | 'image/jpeg' = format === 'png' ? 'image/png' : 'image/jpeg';
		const shotOpts: Record<string, unknown> = {
			type: format,
			...(format === 'jpeg' ? { quality: options.quality ?? 80 } : {}),
			...(options.fullPage ? { fullPage: true } : {}),
		};
		const selector = this.resolveTargetSelector(options.selector);
		const buffer = selector
			? ((await page.locator(selector).first().screenshot(shotOpts)) as Buffer)
			: ((await page.screenshot(shotOpts)) as Buffer);
		const viewport = page.viewportSize?.();
		return {
			buffer,
			mimeType,
			width: viewport?.width,
			height: viewport?.height,
			url: String(page.url()),
		};
	}

	async evaluate(expression: string) {
		const page = await this.ensurePage();
		const value = await page.evaluate((expr: string) => {
			return (0, eval)(expr);
		}, expression);
		return { value, url: String(page.url()) };
	}

	async tabs(input: BrowserTabsInput): Promise<Omit<BrowserTabsResult, 'sessionId'>> {
		const pages: any[] = this.context.pages?.() ?? [];
		for (const p of pages) {
			this.instrumentPage(p);
		}
		const limit = input.limit ?? 50;

		if (input.action === 'console') {
			return {
				action: 'console',
				console: this.consoleLogs.slice(-limit),
			};
		}
		if (input.action === 'network') {
			return {
				action: 'network',
				network: this.networkLogs.slice(-limit),
			};
		}

		const buildTabList = async (): Promise<BrowserTabInfo[]> => {
			const currentPages: any[] = this.context.pages?.() ?? [];
			return Promise.all(
				currentPages.map(async (p, idx) => ({
					id: this.getPageId(p),
					index: idx,
					title: String(await p.title().catch(() => '')),
					url: String(p.url()),
					active: p === this.activePage,
				})),
			);
		};

		if (input.action === 'list') {
			const tabs = await buildTabList();
			return {
				action: 'list',
				tabs,
				activeTabId: this.activePage ? this.getPageId(this.activePage) : undefined,
			};
		}

		const findTargetPage = (): any => {
			if (input.tabId) {
				return pages.find((p) => this.getPageId(p) === input.tabId);
			}
			if (input.index !== undefined) {
				return pages[input.index];
			}
			return this.activePage;
		};

		if (input.action === 'switch') {
			const target = findTargetPage();
			if (!target) {
				throw new Error(`Tab not found (${input.tabId ?? input.index}).`);
			}
			this.activePage = target;
			await target.bringToFront?.();
			const tabs = await buildTabList();
			return {
				action: 'switch',
				tabs,
				activeTabId: this.getPageId(target),
			};
		}

		if (input.action === 'close') {
			const target = findTargetPage();
			if (target && !target.isClosed?.()) {
				await target.close();
			}
			const remaining: any[] = this.context.pages?.() ?? [];
			if (target === this.activePage) {
				this.activePage = remaining[0];
			}
			const tabs = await buildTabList();
			return {
				action: 'close',
				tabs,
				activeTabId: this.activePage ? this.getPageId(this.activePage) : undefined,
			};
		}

		return { action: input.action };
	}

	async dispose(): Promise<void> {
		if (this.mode === 'launch') {
			await this.context.close?.();
		} else if (this.browserToClose) {
			// In CDP attach mode, closing the Playwright Browser instance disconnects without killing user's Chrome.
			await this.browserToClose.close?.();
		}
	}
}

/**
 * Pure CDP WebSocket fallback driver used when `playwright-core` is not installed
 * and the caller connects via `attach_cdp`.
 */
class RawCdpSessionDriver implements BrowserSessionDriver {
	public readonly engine = 'cdp' as const;
	public readonly mode: BrowserMode = 'attach_cdp';

	private conn?: CdpConnection;
	private activeTargetId?: string;
	private readonly refSelectors = new Map<string, string>();
	private readonly consoleLogs: BrowserConsoleEntry[] = [];
	private readonly networkLogs: BrowserNetworkEntry[] = [];

	constructor(private readonly cdpHttpUrl: string) {}

	private async ensureConnected(targetId?: string): Promise<CdpConnection> {
		if (this.conn && (!targetId || targetId === this.activeTargetId)) {
			return this.conn;
		}
		if (this.conn) {
			await this.conn.close();
			this.conn = undefined;
		}

		let wsUrl: string | undefined;
		if (this.cdpHttpUrl.startsWith('ws://') || this.cdpHttpUrl.startsWith('wss://')) {
			wsUrl = this.cdpHttpUrl;
			this.activeTargetId = targetId ?? 'cdp-direct';
		} else {
			const targets = await listCdpTargets(this.cdpHttpUrl);
			const pageTargets = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
			const chosen = targetId ? pageTargets.find((t) => t.id === targetId) : pageTargets[0];
			if (!chosen?.webSocketDebuggerUrl) {
				throw new Error(
					`No inspectable CDP page targets found at ${this.cdpHttpUrl}. Start Chrome with --remote-debugging-port=9222.`,
				);
			}
			wsUrl = chosen.webSocketDebuggerUrl;
			this.activeTargetId = chosen.id;
		}

		const conn = new CdpConnection(wsUrl);
		await conn.connect();
		await conn.send('Page.enable').catch(() => {});
		await conn.send('Runtime.enable').catch(() => {});
		await conn.send('Network.enable').catch(() => {});

		conn.on('Runtime.consoleAPICalled', (params) => {
			const args = Array.isArray(params.args) ? params.args : [];
			const text = args
				.map((a: any) => (a.value !== undefined ? String(a.value) : String(a.description ?? '')))
				.join(' ');
			this.consoleLogs.push({
				level: String(params.type ?? 'log'),
				text,
				timestamp: Date.now(),
			});
			if (this.consoleLogs.length > 200) {
				this.consoleLogs.shift();
			}
		});

		conn.on('Network.responseReceived', (params) => {
			const res = (params.response ?? {}) as Record<string, unknown>;
			this.networkLogs.push({
				url: String(res.url ?? ''),
				method: 'GET',
				status: typeof res.status === 'number' ? res.status : undefined,
				resourceType: typeof params.type === 'string' ? params.type : undefined,
				timestamp: Date.now(),
			});
			if (this.networkLogs.length > 200) {
				this.networkLogs.shift();
			}
		});

		this.conn = conn;
		return conn;
	}

	private async evalJson<T>(expression: string): Promise<T> {
		const conn = await this.ensureConnected();
		const res = await conn.send('Runtime.evaluate', {
			expression,
			returnByValue: true,
			awaitPromise: true,
		});
		const resultObj = res.result as { value?: T } | undefined;
		return resultObj?.value as T;
	}

	async open(url: string) {
		const conn = await this.ensureConnected();
		await conn.send('Page.navigate', { url });
		await new Promise((r) => setTimeout(r, 300));
		const meta = await this.evalJson<{ url: string; title: string }>(
			'({ url: location.href, title: document.title })',
		);
		return {
			url: meta?.url ?? url,
			title: meta?.title ?? '',
			tabId: this.activeTargetId ?? 'cdp-page',
		};
	}

	async snapshot(options?: { includeScreenshot?: boolean; maxElements?: number }) {
		const conn = await this.ensureConnected();
		const maxElements = options?.maxElements ?? 80;
		const elements =
			(await this.evalJson<BrowserInteractiveElement[]>(
				`(${EXTRACT_INTERACTIVE_ELEMENTS_FN})(${maxElements})`,
			)) ?? [];

		this.refSelectors.clear();
		for (const el of elements) {
			this.refSelectors.set(el.ref, el.selector);
		}

		let ariaTree = '';
		try {
			const axRes = await conn.send('Accessibility.getFullAXTree', { depth: 4 });
			const nodes = Array.isArray(axRes.nodes) ? (axRes.nodes as any[]) : [];
			ariaTree = nodes
				.slice(0, 120)
				.map((n) => {
					const role = n.role?.value ?? 'node';
					const name = n.name?.value ? ` ${JSON.stringify(String(n.name.value))}` : '';
					return `- ${role}${name}`;
				})
				.join('\n');
		} catch {
			ariaTree = '';
		}

		const meta = await this.evalJson<{ url: string; title: string }>(
			'({ url: location.href, title: document.title })',
		);
		const url = meta?.url ?? '';
		const title = meta?.title ?? '';
		const summary = formatBrowserSnapshotSummary({ url, title, elements, ariaTree });

		let screenshot: BrowserSnapshotResult['screenshot'];
		if (options?.includeScreenshot) {
			const shot = await this.screenshot({ format: 'jpeg', quality: 70 });
			screenshot = { buffer: shot.buffer, mimeType: shot.mimeType };
		}

		return { url, title, ariaTree, elements, summary, screenshot };
	}

	private resolveSelector(refOrSelector?: string): string | undefined {
		if (!refOrSelector) {
			return undefined;
		}
		const ref = normalizeElementRef(refOrSelector);
		if (ref) {
			const mapped = this.refSelectors.get(ref);
			if (!mapped) {
				throw new Error(
					`Element ref "[${ref}]" not found in latest snapshot. Run browser_snapshot first.`,
				);
			}
			return mapped;
		}
		return refOrSelector;
	}

	async act(input: BrowserActInput): Promise<Omit<BrowserActResult, 'sessionId'>> {
		const selector = this.resolveSelector(input.refOrSelector);
		const safeSelector = selector ? JSON.stringify(selector) : 'null';

		if (input.action === 'upload') {
			throw new Error(
				'File upload via raw CDP fallback is not supported. Install playwright-core for full upload support.',
			);
		}

		if (input.action === 'click') {
			await this.evalJson(`(() => {
				const el = document.querySelector(${safeSelector});
				if (!el) throw new Error('Element not found');
				el.click();
				return true;
			})()`);
		} else if (input.action === 'hover') {
			await this.evalJson(`(() => {
				const el = document.querySelector(${safeSelector});
				if (!el) throw new Error('Element not found');
				el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
				return true;
			})()`);
		} else if (input.action === 'type') {
			const val = JSON.stringify(input.value ?? '');
			await this.evalJson(`(() => {
				const el = ${safeSelector} ? document.querySelector(${safeSelector}) : document.activeElement;
				if (!el) throw new Error('Target element not found');
				el.focus();
				if ('value' in el) {
					el.value = ${input.clearFirst === false ? `el.value + ${val}` : val};
					el.dispatchEvent(new Event('input', { bubbles: true }));
					el.dispatchEvent(new Event('change', { bubbles: true }));
				}
				return true;
			})()`);
		} else if (input.action === 'select') {
			const val = JSON.stringify(input.value ?? '');
			await this.evalJson(`(() => {
				const el = document.querySelector(${safeSelector});
				if (!el) throw new Error('Element not found');
				el.value = ${val};
				el.dispatchEvent(new Event('change', { bubbles: true }));
				return true;
			})()`);
		} else if (input.action === 'scroll') {
			const dx = input.deltaX ?? 0;
			const dy = input.deltaY ?? 500;
			await this.evalJson(`(() => {
				const el = ${safeSelector} ? document.querySelector(${safeSelector}) : window;
				el.scrollBy(${dx}, ${dy});
				return true;
			})()`);
		} else if (input.action === 'press') {
			const conn = await this.ensureConnected();
			const key = input.value ?? 'Enter';
			await conn.send('Input.dispatchKeyEvent', { type: 'keyDown', key });
			await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', key });
		}

		const url = (await this.evalJson<string>('location.href')) ?? '';
		return {
			ok: true,
			action: input.action,
			target: input.refOrSelector,
			resolvedSelector: selector,
			url,
		};
	}

	async screenshot(options: BrowserScreenshotOptions = {}) {
		const conn = await this.ensureConnected();
		const format = options.format ?? 'jpeg';
		const res = await conn.send('Page.captureScreenshot', {
			format,
			...(format === 'jpeg' ? { quality: options.quality ?? 80 } : {}),
		});
		const data = String(res.data ?? '');
		const url = (await this.evalJson<string>('location.href')) ?? '';
		return {
			buffer: Buffer.from(data, 'base64'),
			mimeType: (format === 'png' ? 'image/png' : 'image/jpeg') as 'image/png' | 'image/jpeg',
			url,
		};
	}

	async evaluate(expression: string) {
		const value = await this.evalJson<unknown>(expression);
		const url = (await this.evalJson<string>('location.href')) ?? '';
		return { value, url };
	}

	async tabs(input: BrowserTabsInput): Promise<Omit<BrowserTabsResult, 'sessionId'>> {
		const limit = input.limit ?? 50;
		if (input.action === 'console') {
			return { action: 'console', console: this.consoleLogs.slice(-limit) };
		}
		if (input.action === 'network') {
			return { action: 'network', network: this.networkLogs.slice(-limit) };
		}

		if (this.cdpHttpUrl.startsWith('ws://') || this.cdpHttpUrl.startsWith('wss://')) {
			return {
				action: input.action,
				tabs: [
					{
						id: this.activeTargetId ?? 'cdp-direct',
						index: 0,
						title: '',
						url: '',
						active: true,
					},
				],
				activeTabId: this.activeTargetId,
			};
		}

		const rawTargets = (await listCdpTargets(this.cdpHttpUrl)).filter((t) => t.type === 'page');
		const toTabList = (targets: typeof rawTargets): BrowserTabInfo[] =>
			targets.map((t, idx) => ({
				id: t.id,
				index: idx,
				title: t.title,
				url: t.url,
				active: t.id === this.activeTargetId,
			}));

		if (input.action === 'list') {
			return { action: 'list', tabs: toTabList(rawTargets), activeTabId: this.activeTargetId };
		}

		const target = input.tabId
			? rawTargets.find((t) => t.id === input.tabId)
			: input.index !== undefined
				? rawTargets[input.index]
				: rawTargets.find((t) => t.id === this.activeTargetId);

		if (input.action === 'switch' && target) {
			await activateCdpTarget(this.cdpHttpUrl, target.id);
			await this.ensureConnected(target.id);
			return { action: 'switch', tabs: toTabList(rawTargets), activeTabId: target.id };
		}

		if (input.action === 'close' && target) {
			await closeCdpTarget(this.cdpHttpUrl, target.id);
			if (target.id === this.activeTargetId) {
				await this.conn?.close();
				this.conn = undefined;
				this.activeTargetId = undefined;
			}
			const remaining = (await listCdpTargets(this.cdpHttpUrl)).filter((t) => t.type === 'page');
			return { action: 'close', tabs: toTabList(remaining), activeTabId: this.activeTargetId };
		}

		return { action: input.action, tabs: toTabList(rawTargets), activeTabId: this.activeTargetId };
	}

	async dispose(): Promise<void> {
		await this.conn?.close();
		this.conn = undefined;
	}
}

interface ManagedBrowserSession {
	sessionId: string;
	driver: BrowserSessionDriver;
	createdAt: number;
	lastUsedAt: number;
}

/**
 * Dual-mode Browser Session Manager (`launch` persistent Chromium + `attach_cdp` existing Chrome).
 * Supports dynamic `playwright-core` resolution, raw CDP WebSocket fallback, idle TTL reaping,
 * and clean `dispose()`.
 */
export class BrowserSessionManager {
	private readonly defaultMode: BrowserMode;
	private readonly defaultCdpUrl: string;
	private readonly defaultUserDataDir: string;
	private readonly defaultHeadless: boolean;
	private readonly idleTtlMs: number;
	private readonly playwrightPath?: string;
	private readonly playwrightLoader: () => Promise<PlaywrightCoreModule | null>;
	private readonly driverFactory?: BrowserSessionManagerOptions['driverFactory'];

	private readonly sessions = new Map<string, ManagedBrowserSession>();
	private reapTimer?: ReturnType<typeof setInterval>;

	constructor(options: BrowserSessionManagerOptions = {}) {
		this.defaultMode = options.defaultMode ?? 'launch';
		this.defaultCdpUrl = options.defaultCdpUrl ?? 'http://127.0.0.1:9222';
		this.defaultUserDataDir =
			options.defaultUserDataDir ?? path.join(os.tmpdir(), 'codewiz-browser-profiles');
		this.defaultHeadless = options.defaultHeadless ?? true;
		this.idleTtlMs = options.idleTtlMs ?? 15 * 60 * 1000;
		this.playwrightPath = options.playwrightPath;
		this.driverFactory = options.driverFactory;
		this.playwrightLoader =
			options.playwrightLoader ??
			(async () => {
				const resolved = await resolvePlaywrightCore(this.playwrightPath);
				return resolved?.module ?? null;
			});

		const intervalMs =
			options.reapIntervalMs ?? Math.min(60_000, Math.max(5_000, this.idleTtlMs / 3));
		if (this.idleTtlMs > 0) {
			this.reapTimer = setInterval(() => {
				void this.reapIdleSessions();
			}, intervalMs);
			this.reapTimer.unref?.();
		}
	}

	private async createDriver(
		sessionId: string,
		opts: { mode: BrowserMode; cdpUrl: string; userDataDir: string; headless: boolean },
	): Promise<BrowserSessionDriver> {
		if (this.driverFactory) {
			return this.driverFactory(sessionId, opts);
		}

		const pw = await this.playwrightLoader();
		if (pw) {
			if (opts.mode === 'attach_cdp') {
				const browser = await pw.chromium.connectOverCDP(opts.cdpUrl);
				const contexts = browser.contexts?.() ?? [];
				const context = contexts[0] ?? (await browser.newContext());
				return new PlaywrightSessionDriver('attach_cdp', context, browser);
			}

			fs.mkdirSync(opts.userDataDir, { recursive: true });
			const context = await pw.chromium.launchPersistentContext(opts.userDataDir, {
				headless: opts.headless,
				viewport: { width: 1280, height: 800 },
			});
			return new PlaywrightSessionDriver('launch', context);
		}

		if (opts.mode === 'attach_cdp') {
			return new RawCdpSessionDriver(opts.cdpUrl);
		}

		throw new Error(
			'playwright-core could not be resolved locally or globally. ' +
				'Install `playwright-core`, set CODEWIZ_PLAYWRIGHT_PATH, or use mode="attach_cdp" against Chrome started with --remote-debugging-port=9222.',
		);
	}

	private touchSession(sessionId?: string): ManagedBrowserSession {
		const id = sessionId ?? this.getDefaultSessionId();
		if (!id) {
			throw new Error('No active browser session. Call browser_open first.');
		}
		const session = this.sessions.get(id);
		if (!session) {
			throw new Error(`Browser session "${id}" does not exist. Call browser_open first.`);
		}
		session.lastUsedAt = Date.now();
		return session;
	}

	private getDefaultSessionId(): string | undefined {
		if (this.sessions.has('default')) {
			return 'default';
		}
		const first = this.sessions.keys().next();
		return first.done ? undefined : first.value;
	}

	async open(options: BrowserOpenOptions): Promise<BrowserOpenResult> {
		const sessionId = options.sessionId ?? 'default';
		let session = this.sessions.get(sessionId);

		if (!session) {
			const mode = options.mode ?? (options.cdpUrl ? 'attach_cdp' : this.defaultMode);
			const cdpUrl = options.cdpUrl ?? this.defaultCdpUrl;
			const safeDirName = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
			const userDataDir =
				options.userDataDir ??
				path.join(this.defaultUserDataDir, `${safeDirName}_${randomBytes(2).toString('hex')}`);
			const headless = options.headless ?? this.defaultHeadless;

			const driver = await this.createDriver(sessionId, {
				mode,
				cdpUrl,
				userDataDir,
				headless,
			});
			const now = Date.now();
			session = {
				sessionId,
				driver,
				createdAt: now,
				lastUsedAt: now,
			};
			this.sessions.set(sessionId, session);
		}

		session.lastUsedAt = Date.now();
		const opened = await session.driver.open(options.url, options.waitUntil);
		return {
			sessionId,
			mode: session.driver.mode,
			engine: session.driver.engine,
			...opened,
		};
	}

	async snapshot(
		sessionId?: string,
		options?: { includeScreenshot?: boolean; maxElements?: number },
	): Promise<BrowserSnapshotResult> {
		const session = this.touchSession(sessionId);
		const snap = await session.driver.snapshot(options);
		return {
			sessionId: session.sessionId,
			...snap,
		};
	}

	async act(sessionId: string | undefined, input: BrowserActInput): Promise<BrowserActResult> {
		const session = this.touchSession(sessionId);
		const result = await session.driver.act(input);
		return {
			sessionId: session.sessionId,
			...result,
		};
	}

	async screenshot(
		sessionId?: string,
		options?: BrowserScreenshotOptions,
	): Promise<BrowserScreenshotResult> {
		const session = this.touchSession(sessionId);
		const shot = await session.driver.screenshot(options);
		return {
			sessionId: session.sessionId,
			...shot,
		};
	}

	async evaluate(
		sessionId: string | undefined,
		expression: string,
	): Promise<{ sessionId: string; value: unknown; url: string }> {
		const session = this.touchSession(sessionId);
		const res = await session.driver.evaluate(expression);
		return {
			sessionId: session.sessionId,
			...res,
		};
	}

	async tabs(sessionId: string | undefined, input: BrowserTabsInput): Promise<BrowserTabsResult> {
		const session = this.touchSession(sessionId);
		const res = await session.driver.tabs(input);
		return {
			sessionId: session.sessionId,
			...res,
		};
	}

	listSessionIds(): string[] {
		return [...this.sessions.keys()];
	}

	async closeSession(sessionId: string): Promise<boolean> {
		const session = this.sessions.get(sessionId);
		if (!session) {
			return false;
		}
		this.sessions.delete(sessionId);
		await session.driver.dispose();
		return true;
	}

	async reapIdleSessions(now = Date.now()): Promise<string[]> {
		if (this.idleTtlMs <= 0) {
			return [];
		}
		const reaped: string[] = [];
		for (const [id, session] of this.sessions.entries()) {
			if (now - session.lastUsedAt > this.idleTtlMs) {
				this.sessions.delete(id);
				try {
					await session.driver.dispose();
				} catch {
					// Ignore disposal errors during reaping
				}
				reaped.push(id);
			}
		}
		return reaped;
	}

	async checkAvailability(): Promise<{
		playwrightAvailable: boolean;
		playwrightPath?: string;
		cdpFallbackAvailable: boolean;
		activeSessions: number;
	}> {
		if (this.driverFactory) {
			return {
				playwrightAvailable: true,
				playwrightPath: 'custom-driver-factory',
				cdpFallbackAvailable: typeof globalThis.WebSocket !== 'undefined',
				activeSessions: this.sessions.size,
			};
		}
		const resolved = await resolvePlaywrightCore(this.playwrightPath);
		return {
			playwrightAvailable: resolved !== null,
			playwrightPath: resolved?.resolvedFrom,
			cdpFallbackAvailable: typeof globalThis.WebSocket !== 'undefined',
			activeSessions: this.sessions.size,
		};
	}

	async dispose(): Promise<void> {
		if (this.reapTimer) {
			clearInterval(this.reapTimer);
			this.reapTimer = undefined;
		}
		const all = [...this.sessions.values()];
		this.sessions.clear();
		await Promise.allSettled(all.map((s) => s.driver.dispose()));
	}
}
