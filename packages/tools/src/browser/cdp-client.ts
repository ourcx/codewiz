/**
 * Minimal dependency-free Chrome DevTools Protocol (CDP) WebSocket client.
 * Used as a graceful fallback for `attach_cdp` when `playwright-core` is unavailable.
 */

export interface CdpTargetInfo {
	id: string;
	type: string;
	title: string;
	url: string;
	webSocketDebuggerUrl?: string;
}

interface PendingRequest {
	resolve: (result: Record<string, unknown>) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

export type CdpEventListener = (params: Record<string, unknown>) => void;

export async function listCdpTargets(cdpHttpUrl: string): Promise<CdpTargetInfo[]> {
	const base = cdpHttpUrl.replace(/\/+$/, '');
	const res = await fetch(`${base}/json/list`);
	if (!res.ok) {
		throw new Error(`CDP target discovery failed (${res.status} ${res.statusText}) at ${base}`);
	}
	const data = (await res.json()) as CdpTargetInfo[];
	return Array.isArray(data) ? data : [];
}

export async function activateCdpTarget(cdpHttpUrl: string, targetId: string): Promise<void> {
	const base = cdpHttpUrl.replace(/\/+$/, '');
	await fetch(`${base}/json/activate/${encodeURIComponent(targetId)}`);
}

export async function closeCdpTarget(cdpHttpUrl: string, targetId: string): Promise<void> {
	const base = cdpHttpUrl.replace(/\/+$/, '');
	await fetch(`${base}/json/close/${encodeURIComponent(targetId)}`);
}

export class CdpConnection {
	private ws?: WebSocket;
	private nextId = 1;
	private readonly pending = new Map<number, PendingRequest>();
	private readonly listeners = new Map<string, Set<CdpEventListener>>();
	private closed = false;

	constructor(private readonly wsUrl: string) {}

	async connect(timeoutMs = 10_000): Promise<void> {
		if (typeof globalThis.WebSocket === 'undefined') {
			throw new Error(
				'Global WebSocket is not available in this Node runtime; install playwright-core or upgrade to Node 22+.',
			);
		}
		if (this.ws && this.ws.readyState === globalThis.WebSocket.OPEN) {
			return;
		}

		await new Promise<void>((resolve, reject) => {
			const ws = new globalThis.WebSocket(this.wsUrl);
			this.ws = ws;
			let settled = false;

			const timer = setTimeout(() => {
				if (!settled) {
					settled = true;
					try {
						ws.close();
					} catch {
						// Ignore
					}
					reject(new Error(`Timed out connecting to CDP WebSocket: ${this.wsUrl}`));
				}
			}, timeoutMs);

			ws.addEventListener('open', () => {
				clearTimeout(timer);
				if (!settled) {
					settled = true;
					resolve();
				}
			});

			ws.addEventListener('error', () => {
				clearTimeout(timer);
				if (!settled) {
					settled = true;
					reject(new Error(`Failed to connect to CDP WebSocket: ${this.wsUrl}`));
				}
			});

			ws.addEventListener('message', (event) => {
				this.handleMessage(String(event.data));
			});

			ws.addEventListener('close', () => {
				this.closed = true;
				for (const [id, req] of this.pending.entries()) {
					clearTimeout(req.timer);
					req.reject(new Error('CDP WebSocket closed before response was received.'));
					this.pending.delete(id);
				}
			});
		});
	}

	private handleMessage(raw: string): void {
		let parsed: {
			id?: number;
			method?: string;
			params?: Record<string, unknown>;
			result?: Record<string, unknown>;
			error?: { code?: number; message?: string };
		};
		try {
			parsed = JSON.parse(raw);
		} catch {
			return;
		}

		if (typeof parsed.id === 'number') {
			const req = this.pending.get(parsed.id);
			if (!req) {
				return;
			}
			clearTimeout(req.timer);
			this.pending.delete(parsed.id);
			if (parsed.error) {
				req.reject(
					new Error(
						`CDP error (${parsed.error.code ?? 'unknown'}): ${parsed.error.message ?? 'unknown'}`,
					),
				);
			} else {
				req.resolve(parsed.result ?? {});
			}
			return;
		}

		if (parsed.method) {
			const handlers = this.listeners.get(parsed.method);
			if (handlers) {
				for (const handler of handlers) {
					try {
						handler(parsed.params ?? {});
					} catch {
						// Ignore listener failures
					}
				}
			}
		}
	}

	on(method: string, listener: CdpEventListener): () => void {
		let set = this.listeners.get(method);
		if (!set) {
			set = new Set();
			this.listeners.set(method, set);
		}
		set.add(listener);
		return () => {
			set?.delete(listener);
		};
	}

	async send(
		method: string,
		params: Record<string, unknown> = {},
		timeoutMs = 15_000,
	): Promise<Record<string, unknown>> {
		if (!this.ws || this.closed || this.ws.readyState !== globalThis.WebSocket.OPEN) {
			throw new Error(`CDP connection is not open (${this.wsUrl}).`);
		}
		const id = this.nextId++;
		return new Promise<Record<string, unknown>>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`CDP method "${method}" timed out after ${timeoutMs}ms.`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			this.ws!.send(JSON.stringify({ id, method, params }));
		});
	}

	async close(): Promise<void> {
		this.closed = true;
		for (const [id, req] of this.pending.entries()) {
			clearTimeout(req.timer);
			req.reject(new Error('CDP connection disposed.'));
			this.pending.delete(id);
		}
		if (this.ws) {
			try {
				this.ws.close();
			} catch {
				// Ignore
			}
			this.ws = undefined;
		}
	}
}
