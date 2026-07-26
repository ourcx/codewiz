// 采集级别：
// - off：完全不采集
// - metrics：只采结构化指标（长度、耗时、状态码），不含任何正文
// - verbose：允许附带正文片段，仅用于本地调试
export type TelemetryLevel = 'off' | 'metrics' | 'verbose';

/**
 * 埋点事件。
 * @param ts 时间戳。
 * @param seq 事件序列号。
 * @param sessionId 会话 ID。
 * @param name 事件名称。
 * @param chatId 关联的聊天 ID。
 * @param toolCallId 关联的工具调用 ID。
 * @param props 事件属性。
 */
export interface TelemetryEvent {
	ts: number;
	seq: number;
	sessionId: string;
	name: string;
	chatId?: string;
	toolCallId?: string;
	props?: Record<string, unknown>;
}

// Sink 是写入后端的抽象。
// 当前只有 JsonlFileSink；后续要上报服务端时新增 HttpSink 即可，调用方零改动。
/**
 * Sink 是写入后端的抽象。
 */
export interface TelemetrySink {
	write(events: TelemetryEvent[]): Promise<void>;
	dispose?(): Promise<void> | void;
}
