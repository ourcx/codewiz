import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';

import { JsonlFileSink } from './fileSink.js';
import type { TelemetryEvent, TelemetryLevel, TelemetrySink } from './types';

export * from './types';

const FLUSH_INTERVAL_MS = 1_000;
const FLUSH_BATCH_SIZE = 50;
// 内存缓冲的硬上限：flush 持续失败时丢弃最老事件，绝不无限占用内存。
const MAX_BUFFER_SIZE = 2_000;

// 调试日志流：走 VS Code 官方 LogOutputChannel。
// 好处：输出面板直接可见、日志级别由用户在 UI 里调、自动带时间戳。
// 埋点事件流（下面的 Telemetry）与它彻底分离：一个给人读，一个给机器读。
let cachedLog: vscode.LogOutputChannel | undefined;
/**
 * 获取埋点日志输出通道。这里可以在 vscode 输出面板里查看。
 * @returns 日志通道。
 */
export function log(): vscode.LogOutputChannel {
	cachedLog ??= vscode.window.createOutputChannel('codeWiz', { log: true });
	return cachedLog;
}

/**
 * 埋点系统。
 */
class Telemetry {
	private buffer: TelemetryEvent[] = [];
	private seq = 0;
	private readonly sessionId = crypto.randomUUID();
	private timer?: ReturnType<typeof setInterval>;
	private sinks: TelemetrySink[] = [];
	private getLevel: () => TelemetryLevel = () => 'off';
	private flushing = false;
	private initialized = false;

	// init 前 track 是安全 no-op，因此任何模块都可以直接 import 单例使用，
	// 不需要关心初始化时序。
	/**
	 * 初始化埋点系统。
	 * @param storageDir 存储目录。
	 * @param getLevel 采集级别函数。
	 * @returns
	 */
	init(storageDir: string, getLevel: () => TelemetryLevel): void {
		if (this.initialized) {
			return;
		}
		this.initialized = true;
		this.getLevel = getLevel;

		const fileSink = new JsonlFileSink(storageDir);
		this.sinks = [fileSink];
		// 清理旧文件不阻塞激活流程。
		void fileSink.cleanup().catch(() => undefined);

		this.timer = setInterval(() => {
			void this.flush();
		}, FLUSH_INTERVAL_MS);
		// 不让定时器阻止 Node 进程退出。
		this.timer.unref?.();

		this.track('session.start', {});
	}

	// track 是唯一采集入口，约定：
	// 1. 绝不抛错——埋点系统故障不能影响主链路；
	// 2. 只做入队，序列化和 IO 都发生在 flush；
	// 3. level 为 off 时直接丢弃。
	/**
	 * 采集埋点事件。
	 * @param name 事件名称。
	 * @param props 事件属性。
	 * @param ids 事件关联的聊天 ID 或工具调用 ID。
	 * @returns
	 */
	track(
		name: string,
		props?: Record<string, unknown>,
		ids?: { chatId?: string; toolCallId?: string },
	): void {
		try {
			if (!this.initialized || this.getLevel() === 'off') {
				return;
			}
			this.buffer.push({
				ts: Date.now(),
				seq: this.seq++,
				sessionId: this.sessionId,
				name,
				chatId: ids?.chatId,
				toolCallId: ids?.toolCallId,
				props,
			});
			if (this.buffer.length > MAX_BUFFER_SIZE) {
				// 背压保护：丢最老的，保最新的。
				this.buffer.splice(0, this.buffer.length - MAX_BUFFER_SIZE);
			}
			if (this.buffer.length >= FLUSH_BATCH_SIZE) {
				void this.flush();
			}
		} catch {
			// 静默：埋点永远不打断业务。
		}
	}

	// verbose 级别专用入口：只有用户显式打开 verbose 才会落盘，
	// 需要附带正文片段的调试事件走这里。
	/**
	 * 采集 verbose 级别埋点事件。
	 * @param name 事件名称。
	 * @param props 事件属性。
	 * @returns
	 */
	verbose(name: string, props?: Record<string, unknown>): void {
		if (this.getLevel() !== 'verbose') {
			return;
		}
		this.track(name, props);
	}

	/**
	 * 是否采集 verbose 级别埋点事件。
	 * @returns 是否为 verbose 级别。
	 */
	isVerbose(): boolean {
		return this.getLevel() === 'verbose';
	}

	/**
	 * 刷新埋点事件缓冲区。
	 * @returns
	 */
	async flush(): Promise<void> {
		if (this.flushing || this.buffer.length === 0) {
			return;
		}
		this.flushing = true;
		const batch = this.buffer;
		this.buffer = [];
		try {
			await Promise.all(this.sinks.map((sink) => sink.write(batch)));
		} catch {
			// 写入失败：把这批塞回队头，等下个周期重试；
			// 若期间新事件已让缓冲超限，track 里的背压逻辑会自然淘汰最老事件。
			this.buffer = [...batch, ...this.buffer].slice(-MAX_BUFFER_SIZE);
		} finally {
			this.flushing = false;
		}
	}

	/**
	 * 释放埋点系统资源。
	 * @returns
	 */
	async dispose(): Promise<void> {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
		await this.flush();
		for (const sink of this.sinks) {
			await sink.dispose?.();
		}
	}
}

// 全局单例：任何模块 import { telemetry } 即用。
export const telemetry = new Telemetry();

// extension.activate 里调用一次。
// 返回日志目录路径，便于注册 openLogFolder 命令。
/**
 * 初始化埋点系统。
 * @param context 扩展上下文。
 * @param getLevel 采集级别函数。
 * @returns
 */
export function initTelemetry(
	context: vscode.ExtensionContext,
	getLevel: () => TelemetryLevel,
): string {
	const dir = path.join(context.globalStorageUri.fsPath, 'telemetry');
	telemetry.init(dir, getLevel);
	context.subscriptions.push({
		dispose: () => {
			void telemetry.dispose();
		},
	});
	return dir;
}

// 隐私安全的正文摘要：默认只落长度和短哈希，不落原文。
/**
 * 生成文本摘要。
 * @param text 文本内容。
 * @returns 文本摘要。
 */
export function textMeta(text: string): { chars: number; sha8: string } {
	return {
		chars: text.length,
		sha8: crypto.createHash('sha256').update(text).digest('hex').slice(0, 8),
	};
}
