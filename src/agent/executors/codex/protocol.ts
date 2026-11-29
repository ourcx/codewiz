/**
 * Codex App Server (codex-cli 0.156.1+) 协议的最小类型定义与事件解析器。
 * 具体协议字段仅收敛在 `src/agent/executors/codex/` 内，不向任务管理器和 UI 泄漏。
 */

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
	jsonrpc?: '2.0';
	id: JsonRpcId;
	method: string;
	params?: unknown;
}

export interface JsonRpcNotification {
	jsonrpc?: '2.0';
	method: string;
	params?: unknown;
}

export interface JsonRpcResponse {
	jsonrpc?: '2.0';
	id: JsonRpcId;
	result?: unknown;
	error?: {
		code: number;
		message: string;
		data?: unknown;
	};
}

export type IncomingJsonRpcMessage =
	| ({ kind: 'response' } & JsonRpcResponse)
	| ({ kind: 'request' } & JsonRpcRequest)
	| ({ kind: 'notification' } & JsonRpcNotification);

export function parseJsonRpcLine(line: string): IncomingJsonRpcMessage | null {
	const trimmed = line.trim();
	if (!trimmed) {
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== 'object') {
		return null;
	}
	const obj = parsed as Record<string, unknown>;
	const hasId = typeof obj.id === 'string' || typeof obj.id === 'number';
	const hasMethod = typeof obj.method === 'string';

	if (hasId && !hasMethod) {
		return {
			kind: 'response',
			id: obj.id as JsonRpcId,
			result: obj.result,
			error: obj.error as JsonRpcResponse['error'],
		};
	}
	if (hasId && hasMethod) {
		return {
			kind: 'request',
			id: obj.id as JsonRpcId,
			method: obj.method as string,
			params: obj.params,
		};
	}
	if (hasMethod) {
		return {
			kind: 'notification',
			method: obj.method as string,
			params: obj.params,
		};
	}
	return null;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

export function asString(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
	return typeof value === 'number' ? value : undefined;
}

export function extractThreadIdFromParams(params: unknown): string | undefined {
	const rec = asRecord(params);
	if (!rec) {
		return undefined;
	}
	return (
		asString(rec.threadId) ?? asString(asRecord(rec.thread)?.id) ?? asString(rec.conversationId)
	);
}

export function extractTurnIdFromParams(params: unknown): string | undefined {
	const rec = asRecord(params);
	if (!rec) {
		return undefined;
	}
	return asString(rec.turnId) ?? asString(asRecord(rec.turn)?.id);
}

export function buildUserTextInput(text: string) {
	return [{ type: 'text', text, text_elements: [] }];
}
