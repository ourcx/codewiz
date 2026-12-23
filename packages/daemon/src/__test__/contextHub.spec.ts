import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UnifiedContextHub } from '../context/hub.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codewiz-ctx-hub-'));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
});

describe('UnifiedContextHub', () => {
	it('discovers AGENTS.md, offloads large blobs, enforces optimistic version, and projects deltas', async () => {
		const workspace = await makeTempDir();
		const storage = await makeTempDir();
		await fs.writeFile(
			path.join(workspace, 'AGENTS.md'),
			'# Project Rule\nAlways write tests.\n',
			'utf8',
		);

		const updates: number[] = [];
		const hub = new UnifiedContextHub({
			workspaceRoot: workspace,
			storageDir: storage,
			onUpdate: (ev) => updates.push(ev.version),
		});
		const initial = await hub.init();
		expect(initial.globalRules.some((r) => r.id === 'auto:workspace-agents-md')).toBe(true);

		const bigText = 'A'.repeat(12_000);
		const ev1 = await hub.patch({
			expectedVersion: initial.version,
			upsertItems: [
				{
					id: 'item_big',
					kind: 'file',
					label: 'big.ts',
					path: 'src/big.ts',
					inlinePreview: bigText,
					source: 'tauri',
					pinnedAt: Date.now(),
				},
			],
			upsertMemory: [
				{
					key: 'api_port',
					value: '4876',
					tags: ['daemon'],
					updatedBy: 'coordinator',
					updatedAt: Date.now(),
				},
			],
		});

		expect(ev1.version).toBe(initial.version + 1);
		expect(updates).toEqual([ev1.version]);
		const storedItem = ev1.state.pinnedItems.find((i) => i.id === 'item_big')!;
		expect(storedItem.truncated).toBe(true);
		expect(storedItem.blobId).toMatch(/^[a-f0-9]{64}$/);
		const blobBuf = await hub.readBlob(storedItem.blobId!);
		expect(blobBuf?.toString('utf8')).toBe(bigText);

		// Optimistic lock rejection
		await expect(hub.patch({ expectedVersion: initial.version, clearItems: true })).rejects.toThrow(
			/版本冲突/,
		);

		// Projection returns content when sinceVersion < version, and empty string when caught up
		const projected = hub.projectForBackend('pi', 0);
		expect(projected).toContain('Always write tests.');
		expect(projected).toContain('api_port: 4876');
		expect(projected).toContain('big.ts');
		expect(hub.projectForBackend('pi', hub.getVersion())).toBe('');

		// Editor sync updates active editor
		const ev2 = await hub.editorSync({
			source: 'vscode',
			activeEditor: { path: 'src/index.ts', lineStart: 10, lineEnd: 20, dirty: true },
		});
		expect(ev2.state.environment.activeEditor?.path).toBe('src/index.ts');

		// Reload from storage preserves state
		const reloaded = new UnifiedContextHub({ workspaceRoot: workspace, storageDir: storage });
		const state2 = await reloaded.init();
		expect(state2.version).toBe(ev2.version);
		expect(state2.sharedMemory[0]?.key).toBe('api_port');
		expect((await reloaded.readBlob(storedItem.blobId!))?.length).toBe(12_000);
	});
});
