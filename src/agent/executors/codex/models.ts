import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CodexAppServerClient } from './client.js';
import type { AgentModelOption } from '../../../shared/agent-routing.js';

export function nativeAgentBinary(backend: 'codex' | 'traex'): string {
	const localTraex = join(homedir(), '.local', 'bin', 'traex');
	return backend === 'codex'
		? (process.env.CODEWIZ_CODEX_PATH ?? 'codex')
		: (process.env.CODEWIZ_TRAEX_PATH ?? (existsSync(localTraex) ? localTraex : 'traex'));
}

export async function listNativeModels(client: CodexAppServerClient): Promise<AgentModelOption[]> {
	const models: AgentModelOption[] = [];
	let cursor: string | undefined;
	do {
		const page: {
			data: Array<{ model: string; displayName?: string; hidden?: boolean; isDefault?: boolean }>;
			nextCursor?: string | null;
		} = await client.request('model/list', { limit: 100, cursor }, 10_000);
		for (const model of page.data) {
			if (!model.hidden && model.model) {
				models.push({
					value: model.model,
					label: model.displayName || model.model,
					isDefault: model.isDefault,
				});
			}
		}
		cursor = page.nextCursor || undefined;
	} while (cursor && models.length < 500);
	return models;
}

export async function loadNativeModels(
	backend: 'codex' | 'traex',
	cwd: string,
): Promise<AgentModelOption[]> {
	const client = new CodexAppServerClient({ cwd, codexBinary: nativeAgentBinary(backend) });
	try {
		await client.connect();
		return await listNativeModels(client);
	} finally {
		client.dispose();
	}
}

export async function chooseNativeModel(
	client: CodexAppServerClient,
	requested?: string,
): Promise<string> {
	if (requested?.trim()) {
		return requested.trim();
	}
	const models = await listNativeModels(client);
	const selected = models.find((option) => option.isDefault) ?? models[0];
	if (!selected) {
		throw new Error('当前 CLI 未返回可选模型。请检查登录状态或选择一个具体模型。');
	}
	return selected.value;
}

export function nativeModelError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	if (/model_not_found|model_not_in_accessible_catalog|model.+not supported/i.test(message)) {
		return '当前账号无法使用所选模型。请切换到「CLI 推荐」或选择其他模型。';
	}
	return message;
}
