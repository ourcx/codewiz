import { execFile as execFileCb, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

import type { ToolPackHealth } from '../core/types.js';
import {
	type CaptureScreenOptions,
	type DesktopDriver,
	type DesktopWindowInfo,
	type DisplayMetrics,
	type FocusWindowInput,
	type KeyboardActionInput,
	type KeyboardActionResult,
	type MouseActionInput,
	type MouseActionResult,
	normalizePoint,
	type ScreenCaptureResult,
	toLogicalPoint,
	toLogicalRect,
	type UiTreeNode,
	type UiTreeOptions,
} from './driver.js';

const execFileAsync = promisify(execFileCb);

export interface CommandRunOptions {
	input?: string;
	timeoutMs?: number;
}

export interface CommandRunResult {
	stdout: string;
	stderr: string;
}

export type CommandRunner = (
	command: string,
	args: string[],
	options?: CommandRunOptions,
) => Promise<CommandRunResult>;

export interface MacOSDesktopDriverOptions {
	runner?: CommandRunner;
	tempDir?: string;
	commandTimeoutMs?: number;
	/** Cache display metrics briefly to avoid repeated JXA queries during bursts. */
	displayCacheTtlMs?: number;
}

/** Standard macOS virtual keycodes (Carbon / HIToolbox Events.h). */
const MAC_KEYCODES: Record<string, number> = {
	a: 0,
	s: 1,
	d: 2,
	f: 3,
	h: 4,
	g: 5,
	z: 6,
	x: 7,
	c: 8,
	v: 9,
	b: 11,
	q: 12,
	w: 13,
	e: 14,
	r: 15,
	y: 16,
	t: 17,
	'1': 18,
	'2': 19,
	'3': 20,
	'4': 21,
	'6': 22,
	'5': 23,
	'=': 24,
	'9': 25,
	'7': 26,
	'-': 27,
	'8': 28,
	'0': 29,
	']': 30,
	o: 31,
	u: 32,
	'[': 33,
	i: 34,
	p: 35,
	enter: 36,
	return: 36,
	l: 37,
	j: 38,
	"'": 39,
	k: 40,
	';': 41,
	'\\': 42,
	',': 43,
	'/': 44,
	n: 45,
	m: 46,
	'.': 47,
	tab: 48,
	space: 49,
	'`': 50,
	backspace: 51,
	delete: 51,
	escape: 53,
	esc: 53,
	forwarddelete: 117,
	home: 115,
	end: 119,
	pageup: 116,
	pagedown: 121,
	left: 123,
	arrowleft: 123,
	right: 124,
	arrowright: 124,
	down: 125,
	arrowdown: 125,
	up: 126,
	arrowup: 126,
	f1: 122,
	f2: 120,
	f3: 99,
	f4: 118,
	f5: 96,
	f6: 97,
	f7: 98,
	f8: 100,
	f9: 101,
	f10: 109,
	f11: 103,
	f12: 111,
};

/** macOS CGEventFlags bitmasks. */
const MAC_MODIFIER_FLAGS: Record<string, number> = {
	shift: 0x00020000,
	ctrl: 0x00040000,
	control: 0x00040000,
	alt: 0x00080000,
	option: 0x00080000,
	cmd: 0x00100000,
	command: 0x00100000,
	meta: 0x00100000,
	super: 0x00100000,
};

export function defaultCommandRunner(
	command: string,
	args: string[],
	options?: CommandRunOptions,
): Promise<CommandRunResult> {
	if (options?.input !== undefined) {
		return new Promise<CommandRunResult>((resolve, reject) => {
			const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
			let stdout = '';
			let stderr = '';
			let settled = false;

			const timer =
				options.timeoutMs && options.timeoutMs > 0
					? setTimeout(() => {
							if (!settled) {
								settled = true;
								child.kill('SIGKILL');
								reject(new Error(`Command timed out: ${command}`));
							}
						}, options.timeoutMs)
					: undefined;

			child.stdout.setEncoding('utf8');
			child.stderr.setEncoding('utf8');
			child.stdout.on('data', (chunk: string) => {
				stdout += chunk;
			});
			child.stderr.on('data', (chunk: string) => {
				stderr += chunk;
			});
			child.on('error', (err) => {
				if (timer) {
					clearTimeout(timer);
				}
				if (!settled) {
					settled = true;
					reject(err);
				}
			});
			child.on('close', (code) => {
				if (timer) {
					clearTimeout(timer);
				}
				if (settled) {
					return;
				}
				settled = true;
				if (code === 0) {
					resolve({ stdout, stderr });
				} else {
					reject(new Error(`${command} exited with code ${code}: ${stderr.trim()}`));
				}
			});

			child.stdin.write(options.input);
			child.stdin.end();
		});
	}

	return execFileAsync(command, args, {
		encoding: 'utf8',
		timeout: options?.timeoutMs ?? 15_000,
		maxBuffer: 16 * 1024 * 1024,
	});
}

function parseSipsDimensions(stdout: string): { width: number; height: number } {
	const widthMatch = stdout.match(/pixelWidth:\s*(\d+)/);
	const heightMatch = stdout.match(/pixelHeight:\s*(\d+)/);
	return {
		width: widthMatch ? Number(widthMatch[1]) : 0,
		height: heightMatch ? Number(heightMatch[1]) : 0,
	};
}

export function resolveMacKeySpec(keys: string[]): { keyCode: number; flags: number } {
	let flags = 0;
	let primaryKey: string | undefined;

	for (const raw of keys) {
		const token = raw.trim().toLowerCase();
		if (!token) {
			continue;
		}
		if (token in MAC_MODIFIER_FLAGS) {
			flags |= MAC_MODIFIER_FLAGS[token];
		} else {
			primaryKey = token;
		}
	}

	if (!primaryKey) {
		throw new Error(`No non-modifier key specified in keys: ${JSON.stringify(keys)}`);
	}
	const keyCode = MAC_KEYCODES[primaryKey];
	if (keyCode === undefined) {
		throw new Error(`Unsupported macOS key name: "${primaryKey}"`);
	}
	return { keyCode, flags };
}

/**
 * Zero-compilation macOS DesktopDriver built on built-in macOS CLI & JXA bridges:
 * - `screencapture` + `sips` for fast display/region capture & scaling
 * - JXA `ObjC.import('CoreGraphics')` `CGEvent` for mouse and keyboard injection
 * - `pbcopy`/`pbpaste` + `Cmd+V` for full Unicode / CJK text typing
 * - JXA `System Events` for window enumeration, focus, and AX UI tree sampling
 */
export class MacOSDesktopDriver implements DesktopDriver {
	public readonly platform: NodeJS.Platform = 'darwin';

	private readonly runner: CommandRunner;
	private readonly tempDir: string;
	private readonly commandTimeoutMs: number;
	private readonly displayCacheTtlMs: number;

	private cachedDisplays?: { fetchedAt: number; displays: DisplayMetrics[] };

	constructor(options: MacOSDesktopDriverOptions = {}) {
		this.runner = options.runner ?? defaultCommandRunner;
		this.tempDir = options.tempDir ?? path.join(os.tmpdir(), 'codewiz-macos-driver');
		this.commandTimeoutMs = options.commandTimeoutMs ?? 15_000;
		this.displayCacheTtlMs = options.displayCacheTtlMs ?? 5_000;
	}

	private async runJxa(script: string, timeoutMs = this.commandTimeoutMs): Promise<string> {
		const { stdout } = await this.runner('osascript', ['-l', 'JavaScript', '-e', script], {
			timeoutMs,
		});
		return stdout.trim();
	}

	async getDisplays(): Promise<DisplayMetrics[]> {
		const now = Date.now();
		if (this.cachedDisplays && now - this.cachedDisplays.fetchedAt < this.displayCacheTtlMs) {
			return this.cachedDisplays.displays;
		}

		const script = `
			ObjC.import('AppKit');
			const screens = $.NSScreen.screens;
			const count = screens.count;
			const out = [];
			for (let i = 0; i < count; i++) {
				const s = screens.objectAtIndex(i);
				const frame = s.frame;
				const scale = Number(s.backingScaleFactor || 1);
				const desc = s.deviceDescription;
				const numObj = desc ? desc.objectForKey('NSScreenNumber') : null;
				const displayId = numObj ? String(numObj.unsignedIntValue) : String(i + 1);
				const name = s.localizedName ? ObjC.unwrap(s.localizedName) : ('Display ' + (i + 1));
				out.push({
					displayId,
					index: i + 1,
					name,
					primary: i === 0,
					logicalWidth: Math.round(frame.size.width),
					logicalHeight: Math.round(frame.size.height),
					physicalWidth: Math.round(frame.size.width * scale),
					physicalHeight: Math.round(frame.size.height * scale),
					scaleFactor: scale,
					originX: Math.round(frame.origin.x),
					originY: Math.round(frame.origin.y)
				});
			}
			JSON.stringify(out);
		`;

		try {
			const raw = await this.runJxa(script);
			const parsed = JSON.parse(raw) as DisplayMetrics[];
			if (Array.isArray(parsed) && parsed.length > 0) {
				this.cachedDisplays = { fetchedAt: now, displays: parsed };
				return parsed;
			}
		} catch {
			// Fallback to conservative default display metrics when NSScreen probe fails
		}

		const fallback: DisplayMetrics[] = [
			{
				displayId: '1',
				index: 1,
				name: 'Primary Display',
				primary: true,
				logicalWidth: 1440,
				logicalHeight: 900,
				physicalWidth: 2880,
				physicalHeight: 1800,
				scaleFactor: 2,
				originX: 0,
				originY: 0,
			},
		];
		this.cachedDisplays = { fetchedAt: now, displays: fallback };
		return fallback;
	}

	private async resolveDisplay(displayId?: string): Promise<DisplayMetrics> {
		const displays = await this.getDisplays();
		if (!displayId) {
			return displays.find((d) => d.primary) ?? displays[0];
		}
		return (
			displays.find((d) => d.displayId === displayId || String(d.index) === displayId) ??
			displays[0]
		);
	}

	async captureScreen(options: CaptureScreenOptions = {}): Promise<ScreenCaptureResult> {
		await fs.mkdir(this.tempDir, { recursive: true });
		const display = await this.resolveDisplay(options.displayId);
		const format = options.format ?? 'jpeg';
		const ext = format === 'png' ? 'png' : 'jpg';
		const mimeType: 'image/jpeg' | 'image/png' = format === 'png' ? 'image/png' : 'image/jpeg';
		const filePath = path.join(
			this.tempDir,
			`capture_${Date.now()}_${randomBytes(4).toString('hex')}.${ext}`,
		);

		const args: string[] = ['-x', '-t', ext];
		if (options.region) {
			const logicalRect = toLogicalRect(options.region, display, options.coordinateSpace);
			args.push(
				'-R',
				`${logicalRect.x},${logicalRect.y},${logicalRect.width},${logicalRect.height}`,
			);
		} else if (display.index >= 1) {
			args.push('-D', String(display.index));
		}
		args.push(filePath);

		try {
			await this.runner('screencapture', args, { timeoutMs: this.commandTimeoutMs });

			let dims = parseSipsDimensions(
				(await this.runner('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', filePath])).stdout,
			);

			if (options.maxWidth && dims.width > options.maxWidth) {
				const sipsArgs: string[] = ['--resampleWidth', String(Math.round(options.maxWidth))];
				if (format === 'jpeg' && options.quality !== undefined) {
					sipsArgs.push('-s', 'formatOptions', String(Math.round(options.quality)));
				}
				sipsArgs.push(filePath);
				await this.runner('sips', sipsArgs, { timeoutMs: this.commandTimeoutMs });
				dims = parseSipsDimensions(
					(await this.runner('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', filePath])).stdout,
				);
			} else if (format === 'jpeg' && options.quality !== undefined) {
				await this.runner(
					'sips',
					['-s', 'formatOptions', String(Math.round(options.quality)), filePath],
					{ timeoutMs: this.commandTimeoutMs },
				);
			}

			const buffer = await fs.readFile(filePath);
			const width = dims.width || display.physicalWidth;
			const height = dims.height || display.physicalHeight;

			return {
				buffer,
				mimeType,
				width,
				height,
				logicalWidth: display.logicalWidth,
				logicalHeight: display.logicalHeight,
				scaleFactor: display.scaleFactor,
				displayId: display.displayId,
				capturedAt: Date.now(),
			};
		} finally {
			try {
				await fs.unlink(filePath);
			} catch {
				// Ignore cleanup errors
			}
		}
	}

	async mouse(input: MouseActionInput): Promise<MouseActionResult> {
		const display = await this.resolveDisplay(input.displayId);
		const logicalPoint =
			input.x !== undefined && input.y !== undefined
				? toLogicalPoint(input.x, input.y, display, input.coordinateSpace)
				: undefined;
		const endLogicalPoint =
			input.x2 !== undefined && input.y2 !== undefined
				? toLogicalPoint(input.x2, input.y2, display, input.coordinateSpace)
				: undefined;

		const button = input.button ?? (input.action === 'right_click' ? 'right' : 'left');
		const payload = JSON.stringify({
			action: input.action,
			x: logicalPoint?.x ?? null,
			y: logicalPoint?.y ?? null,
			x2: endLogicalPoint?.x ?? null,
			y2: endLogicalPoint?.y ?? null,
			deltaX: input.deltaX ?? 0,
			deltaY: input.deltaY ?? 0,
			button,
			durationMs: input.durationMs ?? 120,
		});

		const script = `
			ObjC.import('CoreGraphics');
			const p = ${payload};
			const btnMap = {
				left: { btn: $.kCGMouseButtonLeft, down: $.kCGEventLeftMouseDown, up: $.kCGEventLeftMouseUp, drag: $.kCGEventLeftMouseDragged },
				right: { btn: $.kCGMouseButtonRight, down: $.kCGEventRightMouseDown, up: $.kCGEventRightMouseUp, drag: $.kCGEventRightMouseDragged },
				middle: { btn: $.kCGMouseButtonCenter, down: $.kCGEventOtherMouseDown, up: $.kCGEventOtherMouseUp, drag: $.kCGEventOtherMouseDragged }
			};
			const cfg = btnMap[p.button] || btnMap.left;
			function postMouse(type, x, y, clickState) {
				const pt = $.CGPointMake(x, y);
				const ev = $.CGEventCreateMouseEvent(null, type, pt, cfg.btn);
				if (clickState) {
					$.CGEventSetIntegerValueField(ev, $.kCGMouseEventClickState, clickState);
				}
				$.CGEventPost($.kCGHIDEventTap, ev);
			}
			if (p.action === 'move') {
				postMouse($.kCGEventMouseMoved, p.x, p.y);
			} else if (p.action === 'down') {
				postMouse(cfg.down, p.x, p.y, 1);
			} else if (p.action === 'up') {
				postMouse(cfg.up, p.x, p.y, 1);
			} else if (p.action === 'click' || p.action === 'right_click') {
				postMouse($.kCGEventMouseMoved, p.x, p.y);
				postMouse(cfg.down, p.x, p.y, 1);
				delay(0.02);
				postMouse(cfg.up, p.x, p.y, 1);
			} else if (p.action === 'double_click') {
				postMouse($.kCGEventMouseMoved, p.x, p.y);
				postMouse(cfg.down, p.x, p.y, 1);
				postMouse(cfg.up, p.x, p.y, 1);
				delay(0.03);
				postMouse(cfg.down, p.x, p.y, 2);
				postMouse(cfg.up, p.x, p.y, 2);
			} else if (p.action === 'drag') {
				postMouse($.kCGEventMouseMoved, p.x, p.y);
				postMouse(cfg.down, p.x, p.y, 1);
				const steps = Math.max(4, Math.min(20, Math.round(p.durationMs / 15)));
				for (let i = 1; i <= steps; i++) {
					const t = i / steps;
					const cx = p.x + (p.x2 - p.x) * t;
					const cy = p.y + (p.y2 - p.y) * t;
					postMouse(cfg.drag, cx, cy, 1);
					delay(Math.max(0.005, (p.durationMs / 1000) / steps));
				}
				postMouse(cfg.up, p.x2, p.y2, 1);
			} else if (p.action === 'scroll') {
				if (p.x !== null && p.y !== null) {
					postMouse($.kCGEventMouseMoved, p.x, p.y);
				}
				const ev = $.CGEventCreateScrollWheelEvent(
					null,
					$.kCGScrollEventUnitPixel,
					2,
					Math.round(-p.deltaY),
					Math.round(-p.deltaX)
				);
				$.CGEventPost($.kCGHIDEventTap, ev);
			}
			'ok';
		`;

		await this.runJxa(script);

		return {
			ok: true,
			action: input.action,
			logicalPoint,
			normalizedPoint: logicalPoint
				? normalizePoint(logicalPoint.x, logicalPoint.y, display, 'logical')
				: undefined,
			endLogicalPoint,
			displayId: display.displayId,
			scaleFactor: display.scaleFactor,
		};
	}

	private async postKeyCode(keyCode: number, flags: number): Promise<void> {
		const script = `
			ObjC.import('CoreGraphics');
			const down = $.CGEventCreateKeyboardEvent(null, ${keyCode}, true);
			const up = $.CGEventCreateKeyboardEvent(null, ${keyCode}, false);
			if (${flags} !== 0) {
				$.CGEventSetFlags(down, ${flags});
				$.CGEventSetFlags(up, ${flags});
			}
			$.CGEventPost($.kCGHIDEventTap, down);
			delay(0.015);
			$.CGEventPost($.kCGHIDEventTap, up);
			'ok';
		`;
		await this.runJxa(script);
	}

	async keyboard(input: KeyboardActionInput): Promise<KeyboardActionResult> {
		if (input.action === 'type') {
			const text = input.text ?? '';
			if (!text) {
				return { ok: true, action: 'type', detail: 'empty text' };
			}
			const preserve = input.preserveClipboard !== false;
			let previousClipboard: string | undefined;
			if (preserve) {
				try {
					previousClipboard = (await this.runner('pbpaste', [], { timeoutMs: 3_000 })).stdout;
				} catch {
					previousClipboard = undefined;
				}
			}

			try {
				await this.runner('pbcopy', [], { input: text, timeoutMs: 5_000 });
				// Paste via Cmd+V (macOS keycode 9 = 'v', Cmd flag = 0x00100000)
				await this.postKeyCode(MAC_KEYCODES.v, MAC_MODIFIER_FLAGS.cmd);
			} finally {
				if (preserve && previousClipboard !== undefined) {
					// Small delay so target app consumes paste before restoring clipboard
					await new Promise((r) => setTimeout(r, 80));
					try {
						await this.runner('pbcopy', [], {
							input: previousClipboard,
							timeoutMs: 3_000,
						});
					} catch {
						// Ignore restore failure
					}
				}
			}
			return {
				ok: true,
				action: 'type',
				detail: `typed ${text.length} chars via pbcopy+Cmd+V`,
			};
		}

		if (input.action === 'press') {
			const key = input.key ?? input.keys?.[0];
			if (!key) {
				throw new Error('keyboard press requires `key`');
			}
			const { keyCode, flags } = resolveMacKeySpec([key]);
			await this.postKeyCode(keyCode, flags);
			return { ok: true, action: 'press', detail: key };
		}

		if (input.action === 'hotkey') {
			const keys = input.keys ?? [];
			if (keys.length === 0) {
				throw new Error('keyboard hotkey requires non-empty `keys`');
			}
			const { keyCode, flags } = resolveMacKeySpec(keys);
			await this.postKeyCode(keyCode, flags);
			return { ok: true, action: 'hotkey', detail: keys.join('+') };
		}

		throw new Error(`Unsupported keyboard action: ${String(input.action)}`);
	}

	async listWindows(): Promise<DesktopWindowInfo[]> {
		const script = `
			const se = Application('System Events');
			const procs = se.applicationProcesses.whose({ backgroundOnly: false })();
			const results = [];
			for (let i = 0; i < procs.length; i++) {
				const proc = procs[i];
				let appName = '';
				let pid = 0;
				let frontmost = false;
				try {
					appName = String(proc.name());
					pid = Number(proc.unixId());
					frontmost = Boolean(proc.frontmost());
				} catch (e) {
					continue;
				}
				let wins = [];
				try {
					wins = proc.windows();
				} catch (e) {
					wins = [];
				}
				for (let j = 0; j < wins.length; j++) {
					const w = wins[j];
					try {
						const title = String(w.name() || '');
						const pos = w.position();
						const size = w.size();
						results.push({
							id: pid + ':' + j,
							pid,
							appName,
							title,
							focused: frontmost && j === 0,
							bounds: pos && size ? { x: pos[0], y: pos[1], width: size[0], height: size[1] } : undefined
						});
					} catch (e) {
						// Skip inaccessible windows
					}
				}
			}
			JSON.stringify(results);
		`;
		const raw = await this.runJxa(script);
		return raw ? (JSON.parse(raw) as DesktopWindowInfo[]) : [];
	}

	async focusWindow(target: FocusWindowInput): Promise<DesktopWindowInfo | null> {
		const payload = JSON.stringify({
			pid: target.pid ?? null,
			appName: target.appName ?? null,
			title: target.title ?? null,
			windowId: target.windowId ?? null,
		});
		const script = `
			const target = ${payload};
			const se = Application('System Events');
			const procs = se.applicationProcesses.whose({ backgroundOnly: false })();
			let matched = null;
			for (let i = 0; i < procs.length; i++) {
				const proc = procs[i];
				let appName = '';
				let pid = 0;
				try {
					appName = String(proc.name());
					pid = Number(proc.unixId());
				} catch (e) {
					continue;
				}
				if (target.pid !== null && pid !== target.pid) continue;
				if (target.appName && !appName.toLowerCase().includes(target.appName.toLowerCase())) continue;
				let wins = [];
				try { wins = proc.windows(); } catch (e) { wins = []; }
				for (let j = 0; j < wins.length; j++) {
					const w = wins[j];
					let title = '';
					try { title = String(w.name() || ''); } catch (e) {}
					const id = pid + ':' + j;
					if (target.windowId && id !== target.windowId) continue;
					if (target.title && !title.toLowerCase().includes(target.title.toLowerCase())) continue;
					try { proc.frontmost = true; } catch (e) {}
					try { w.actions.byName('AXRaise').perform(); } catch (e) {}
					let bounds = undefined;
					try {
						const pos = w.position();
						const size = w.size();
						bounds = { x: pos[0], y: pos[1], width: size[0], height: size[1] };
					} catch (e) {}
					matched = { id, pid, appName, title, focused: true, bounds };
					break;
				}
				if (matched) break;
				if (!target.title && !target.windowId && (target.pid !== null || target.appName)) {
					try { proc.frontmost = true; } catch (e) {}
					matched = { id: pid + ':0', pid, appName, title: '', focused: true };
					break;
				}
			}
			JSON.stringify(matched);
		`;
		const raw = await this.runJxa(script);
		return raw ? (JSON.parse(raw) as DesktopWindowInfo | null) : null;
	}

	async getUiTree(options: UiTreeOptions = {}): Promise<UiTreeNode> {
		const payload = JSON.stringify({
			pid: options.pid ?? null,
			appName: options.appName ?? null,
			maxDepth: Math.max(1, Math.min(8, options.maxDepth ?? 4)),
			maxNodes: Math.max(10, Math.min(500, options.maxNodes ?? 150)),
		});
		const script = `
			const opts = ${payload};
			const se = Application('System Events');
			let proc = null;
			if (opts.pid !== null) {
				const matches = se.applicationProcesses.whose({ unixId: opts.pid })();
				proc = matches[0] || null;
			} else if (opts.appName) {
				const matches = se.applicationProcesses.whose({ name: opts.appName })();
				proc = matches[0] || null;
			} else {
				const matches = se.applicationProcesses.whose({ frontmost: true })();
				proc = matches[0] || null;
			}
			if (!proc) {
				JSON.stringify({ role: 'AXApplication', name: 'Unknown', children: [] });
			} else {
				let visited = 0;
				function readNode(el, depth) {
					visited++;
					let role = 'AXUnknown';
					let title = undefined;
					let name = undefined;
					let value = undefined;
					let description = undefined;
					let bounds = undefined;
					try { role = String(el.role()); } catch (e) {}
					try { const t = el.title(); if (t) title = String(t); } catch (e) {}
					try { const n = el.name(); if (n) name = String(n); } catch (e) {}
					try {
						const v = el.value();
						if (v !== null && v !== undefined && v !== '') value = String(v).slice(0, 120);
					} catch (e) {}
					try { const d = el.description(); if (d) description = String(d); } catch (e) {}
					try {
						const pos = el.position();
						const size = el.size();
						if (pos && size) bounds = { x: pos[0], y: pos[1], width: size[0], height: size[1] };
					} catch (e) {}
					const node = { role };
					if (title) node.title = title;
					if (name) node.name = name;
					if (value) node.value = value;
					if (description) node.description = description;
					if (bounds) node.bounds = bounds;
					if (depth >= opts.maxDepth) return node;
					let kids = [];
					try { kids = el.uiElements(); } catch (e) { kids = []; }
					if (kids && kids.length > 0) {
						node.children = [];
						for (let i = 0; i < kids.length; i++) {
							if (visited >= opts.maxNodes) {
								node.truncated = true;
								break;
							}
							node.children.push(readNode(kids[i], depth + 1));
						}
					}
					return node;
				}
				const root = {
					role: 'AXApplication',
					name: String(proc.name()),
					children: []
				};
				let wins = [];
				try { wins = proc.windows(); } catch (e) { wins = []; }
				for (let i = 0; i < wins.length && visited < opts.maxNodes; i++) {
					root.children.push(readNode(wins[i], 1));
				}
				JSON.stringify(root);
			}
		`;
		const raw = await this.runJxa(script);
		return raw ? (JSON.parse(raw) as UiTreeNode) : { role: 'AXApplication', children: [] };
	}

	async healthCheck(): Promise<ToolPackHealth> {
		const checkedAt = Date.now();
		if (process.platform !== 'darwin') {
			return {
				ok: false,
				status: 'unavailable',
				message: 'MacOSDesktopDriver requires macOS (darwin).',
				checkedAt,
			};
		}

		const checks: Record<string, boolean> = {};
		for (const bin of ['screencapture', 'osascript', 'sips', 'pbcopy']) {
			try {
				await this.runner('which', [bin], { timeoutMs: 3_000 });
				checks[bin] = true;
			} catch {
				checks[bin] = false;
			}
		}

		let screenRecordingGranted: boolean | undefined;
		let accessibilityGranted: boolean | undefined;
		try {
			const permRaw = await this.runJxa(
				`
				ObjC.import('CoreGraphics');
				ObjC.import('ApplicationServices');
				let screen = null;
				let ax = null;
				try { screen = Boolean($.CGPreflightScreenCaptureAccess()); } catch (e) {}
				try { ax = Boolean($.AXIsProcessTrusted()); } catch (e) {}
				JSON.stringify({ screen, ax });
				`,
				5_000,
			);
			const perms = JSON.parse(permRaw) as { screen: boolean | null; ax: boolean | null };
			if (typeof perms.screen === 'boolean') {
				screenRecordingGranted = perms.screen;
			}
			if (typeof perms.ax === 'boolean') {
				accessibilityGranted = perms.ax;
			}
		} catch {
			// Permission probe is best-effort
		}

		const allBinsAvailable = Object.values(checks).every(Boolean);
		const permissionsMissing = screenRecordingGranted === false || accessibilityGranted === false;

		return {
			ok: allBinsAvailable,
			status: !allBinsAvailable ? 'unavailable' : permissionsMissing ? 'degraded' : 'ready',
			message: !allBinsAvailable
				? 'Missing required macOS CLI utilities.'
				: permissionsMissing
					? 'macOS Screen Recording or Accessibility permission not granted.'
					: 'macOS desktop driver ready.',
			details: {
				binaries: checks,
				screenRecordingGranted,
				accessibilityGranted,
			},
			checkedAt,
		};
	}
}
