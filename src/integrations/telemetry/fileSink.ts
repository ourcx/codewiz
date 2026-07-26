import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { TelemetryEvent, TelemetrySink } from './types';

// 本地文件保留策略：超过 14 天或总量超过 50MB 的旧文件在启动时清理。
const MAX_AGE_DAYS = 14;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const FILE_PATTERN = /^events-\d{4}-\d{2}-\d{2}\.jsonl$/;

// JSONL 追加写入 + 按天轮转。
// 选 JSONL 的原因：
// - append 是最便宜的写入方式，崩溃最多损失最后一行；
// - 每行独立 JSON，jq / DuckDB / pandas 都能直接消费；
// - 按天分文件后，轮转和清理只是文件级操作，不需要重写内容。
/**
 * JSONL 文件写入器。
 */
export class JsonlFileSink implements TelemetrySink {
	constructor(private readonly dir: string) {}

	/**
	 * 生成 JSONL 文件名。
	 * @param ts 时间戳。
	 * @returns ts 时间戳。
	 * @returns 文件名。
	 */
	private fileNameFor(ts: number): string {
		const d = new Date(ts);
		const mm = String(d.getMonth() + 1).padStart(2, '0');
		const dd = String(d.getDate()).padStart(2, '0');
		return `events-${d.getFullYear()}-${mm}-${dd}.jsonl`;
	}

	/**
	 * 写入埋点事件到 JSONL 文件。
	 * @param events 埋点事件列表。
	 * @returns
	 */
	async write(events: TelemetryEvent[]): Promise<void> {
		if (events.length === 0) {
			return;
		}
		await fs.mkdir(this.dir, { recursive: true });

		// 同一批缓冲可能跨越午夜，按目标文件分组后分别追加。
		const byFile = new Map<string, string[]>();
		for (const event of events) {
			const file = this.fileNameFor(event.ts);
			const lines = byFile.get(file) ?? [];
			lines.push(JSON.stringify(event));
			byFile.set(file, lines);
		}

		for (const [file, lines] of byFile) {
			await fs.appendFile(path.join(this.dir, file), `${lines.join('\n')}\n`, 'utf8');
		}
	}

	// 启动时调用一次即可；失败静默，清不掉旧日志不应影响扩展使用。
	/**
	 * 清理旧 JSONL 文件。
	 * @returns
	 */
	async cleanup(): Promise<void> {
		let entries: string[];
		try {
			entries = await fs.readdir(this.dir);
		} catch {
			return;
		}

		const files: Array<{ name: string; mtimeMs: number; size: number }> = [];
		for (const name of entries) {
			if (!FILE_PATTERN.test(name)) {
				continue;
			}
			try {
				const stat = await fs.stat(path.join(this.dir, name));
				files.push({ name, mtimeMs: stat.mtimeMs, size: stat.size });
			} catch {
				// 单个文件 stat 失败直接跳过。
			}
		}

		const now = Date.now();
		const maxAgeMs = MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
		// 旧文件在前，先按时间淘汰，再按总量淘汰。
		files.sort((a, b) => a.mtimeMs - b.mtimeMs);

		let totalBytes = files.reduce((sum, file) => sum + file.size, 0);
		for (const file of files) {
			const expired = now - file.mtimeMs > maxAgeMs;
			const overBudget = totalBytes > MAX_TOTAL_BYTES;
			if (!expired && !overBudget) {
				break;
			}
			try {
				await fs.unlink(path.join(this.dir, file.name));
				totalBytes -= file.size;
			} catch {
				// 删除失败忽略，下次启动再试。
			}
		}
	}
}
