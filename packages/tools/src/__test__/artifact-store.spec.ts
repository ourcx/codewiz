import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { LocalArtifactStore } from '../core/artifact-store.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codewiz-art-test-'));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe('LocalArtifactStore', () => {
	it('persists artifacts to disk, indexes by SHA-256, and deduplicates identical content', async () => {
		const dir = await makeTempDir();
		const store = new LocalArtifactStore({ artifactsDir: dir });

		const payload = Buffer.from('fake-png-bytes-123456');
		const first = await store.save({
			kind: 'image',
			mimeType: 'image/png',
			data: payload,
			width: 800,
			height: 600,
			label: 'shot-1',
			includePreview: true,
		});

		expect(first.id).toMatch(/^art_/);
		expect(first.sizeBytes).toBe(payload.byteLength);
		expect(first.sha256).toHaveLength(64);
		expect(first.previewBase64).toBe(payload.toString('base64'));
		expect(first.previewMimeType).toBe('image/png');
		expect(store.get(first.id)?.sha256).toBe(first.sha256);
		expect(store.getBySha256(first.sha256)?.id).toBe(first.id);

		const readBack = await store.readBuffer(first.id);
		expect(readBack?.equals(payload)).toBe(true);

		// Deduplication reuses same id & disk path
		const second = await store.save({
			kind: 'image',
			mimeType: 'image/png',
			data: payload,
			label: 'shot-1-dup',
		});
		expect(second.id).toBe(first.id);
		expect(second.path).toBe(first.path);
		expect(second.label).toBe('shot-1-dup');
		expect(store.list()).toHaveLength(1);
	});

	it('omits inline base64 preview when binary payload exceeds threshold and truncates text previews', async () => {
		const dir = await makeTempDir();
		const store = new LocalArtifactStore({
			artifactsDir: dir,
			maxInlinePreviewBytes: 16,
			maxPreviewTextChars: 10,
		});

		const largeImage = await store.save({
			kind: 'image',
			mimeType: 'image/jpeg',
			data: Buffer.alloc(64, 0xab),
			includePreview: true,
		});
		expect(largeImage.previewBase64).toBeUndefined();

		const textSnap = await store.save({
			kind: 'dom_snapshot',
			mimeType: 'text/plain',
			data: '0123456789abcdef',
			includePreview: true,
		});
		expect(textSnap.previewText).toBe('0123456789…');
	});

	it('cleans up oldest artifacts by maxFiles, maxTotalBytes, and maxAgeMs', async () => {
		const dir = await makeTempDir();
		const store = new LocalArtifactStore({ artifactsDir: dir, deduplicate: false });

		const a1 = await store.save({
			kind: 'text',
			mimeType: 'text/plain',
			data: 'aaaa1111',
		});
		await new Promise((r) => setTimeout(r, 15));
		const a2 = await store.save({
			kind: 'text',
			mimeType: 'text/plain',
			data: 'bbbb2222',
		});
		await new Promise((r) => setTimeout(r, 15));
		const a3 = await store.save({
			kind: 'text',
			mimeType: 'text/plain',
			data: 'cccc3333',
		});

		const res1 = await store.cleanup({ maxFiles: 2 });
		expect(res1.removedIds).toEqual([a1.id]);
		expect(res1.remainingFiles).toBe(2);
		expect(store.get(a1.id)).toBeUndefined();
		await expect(fs.access(a1.path)).rejects.toThrow();

		const res2 = await store.cleanup({ maxTotalBytes: 8 });
		expect(res2.removedIds).toEqual([a2.id]);
		expect(res2.remainingFiles).toBe(1);
		expect(store.get(a3.id)).toBeDefined();

		await new Promise((r) => setTimeout(r, 15));
		const res3 = await store.cleanup({ maxAgeMs: 5 });
		expect(res3.removedIds).toEqual([a3.id]);
		expect(res3.remainingFiles).toBe(0);
	});
});
