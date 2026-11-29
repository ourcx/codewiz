import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

import {
	parseJsonRpcLine,
	type JsonRpcId,
	type JsonRpcNotification,
	type JsonRpcRequest,
} from './protocol.js';

export interface CodexAppServerClientOptions {
	codexBinary?: string;
	cwd?: string;
	onNotification?: (notification: JsonRpcNotification) => void;
	onServerRequest?: (request: JsonRpcRequest) => void;
	onClose?: (reason: string) => void;
}

interface PendingRpc {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * 管理单个 `codex app-server --listen stdio://` 子进程的 JSON-RPC 双向通道。
 */
export class CodexAppServerClient {
	private child?: ChildProcessWithoutNullStreams;
	private nextId = 1;
	private readonly pending = new Map<JsonRpcId, PendingRpc>();
	private initialized = false;
	private closed = false;
	private stderrBuffer = '';

	public constructor(private readonly options: CodexAppServerClientOptions = {}) {}

	public isConnected(): boolean {
		return Boolean(this.child && !this.closed && this.initialized);
	}

	public async connect(timeoutMs?: number): Promise<void> {
		if (this.isConnected()) {
			return;
		}
		const binary = this.options.codexBinary ?? 'codex';
		const env = { ...process.env };
		delete env.CODEWIZ_TASK_TOKEN;
		const child = spawn(binary, ['app-server', '--listen', 'stdio://'], {
			cwd: this.options.cwd ?? process.cwd(),
			env,
			stdio: ['pipe', 'pipe', 'pipe'],
			windowsHide: true,
		});

		this.child = child;
		this.closed = false;
		this.stderrBuffer = '';

		const rl = createInterface({ input: child.stdout });
		rl.on('line', (line) => {
			this.handleLine(line);
		});

		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk: string) => {
			this.stderrBuffer = (this.stderrBuffer + chunk).slice(-4000);
		});

		child.once('error', (error) => {
			this.handleDisconnect(`codex app-server 进程错误：${error.message}`);
		});

		child.once('exit', (code, signal) => {
			const detail = this.stderrBuffer.trim();
			const reason = `codex app-server 进程退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${detail ? `: ${detail}` : ''}`;
			this.handleDisconnect(reason);
		});

		await this.request(
			'initialize',
			{
				clientInfo: {
					name: 'codeWiz',
					title: 'codeWiz',
					version: '0.0.1',
				},
				capabilities: {
					experimentalApi: true,
				},
			},
			timeoutMs,
		);
		this.notify('initialized');
		this.initialized = true;
	}

	public request<T = unknown>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
		if (!this.child || this.closed) {
			return Promise.reject(new Error('codex app-server 未连接。'));
		}
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`codex app-server 请求超时：${method}`));
			}, timeoutMs);

			this.pending.set(id, {
				resolve: (value) => resolve(value as T),
				reject,
				timer,
			});

			this.writeRaw({
				jsonrpc: '2.0',
				id,
				method,
				...(params !== undefined ? { params } : {}),
			});
		});
	}

	public notify(method: string, params?: unknown): void {
		if (!this.child || this.closed) {
			return;
		}
		this.writeRaw({
			jsonrpc: '2.0',
			method,
			...(params !== undefined ? { params } : {}),
		});
	}

	public respond(id: JsonRpcId, result: unknown): void {
		if (!this.child || this.closed) {
			throw new Error('codex app-server 未连接，无法回传审批结果。');
		}
		this.writeRaw({
			jsonrpc: '2.0',
			id,
			result,
		});
	}

	public respondError(id: JsonRpcId, code: number, message: string): void {
		if (!this.child || this.closed) {
			return;
		}
		this.writeRaw({
			jsonrpc: '2.0',
			id,
			error: { code, message },
		});
	}

	public handleLine(line: string): void {
		const message = parseJsonRpcLine(line);
		if (!message) {
			return;
		}
		if (message.kind === 'response') {
			const entry = this.pending.get(message.id);
			if (!entry) {
				return;
			}
			this.pending.delete(message.id);
			clearTimeout(entry.timer);
			if (message.error) {
				entry.reject(new Error(message.error.message || `RPC error ${message.error.code}`));
			} else {
				entry.resolve(message.result);
			}
			return;
		}
		if (message.kind === 'request') {
			this.options.onServerRequest?.(message);
			return;
		}
		this.options.onNotification?.(message);
	}

	public dispose(): void {
		this.closed = true;
		this.initialized = false;
		for (const [id, entry] of this.pending.entries()) {
			clearTimeout(entry.timer);
			entry.reject(new Error('codex app-server 连接已关闭。'));
			this.pending.delete(id);
		}
		if (this.child && !this.child.killed) {
			this.child.kill();
		}
		this.child = undefined;
	}

	private writeRaw(payload: unknown): void {
		if (!this.child || !this.child.stdin.writable) {
			return;
		}
		this.child.stdin.write(`${JSON.stringify(payload)}\n`);
	}

	private handleDisconnect(reason: string): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		this.initialized = false;
		for (const [id, entry] of this.pending.entries()) {
			clearTimeout(entry.timer);
			entry.reject(new Error(reason));
			this.pending.delete(id);
		}
		this.child = undefined;
		this.options.onClose?.(reason);
	}
}
