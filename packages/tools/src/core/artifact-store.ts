import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type {
	ArtifactCleanupOptions,
	ArtifactCleanupResult,
	ArtifactStore,
	SaveArtifactInput,
	ToolArtifact,
	ToolArtifactKind,
} from './types.js';

export interface LocalArtifactStoreOptions {
	artifactsDir?: string;
	/** Reuse existing disk file when an identical SHA-256 + mimeType artifact already exists. */
	deduplicate?: boolean;
	/** Max binary bytes eligible for inline base64 preview when `includePreview` is requested. */
	maxInlinePreviewBytes?: number;
	/** Max UTF-8 characters included in `previewText` for text/json/dom_snapshot artifacts. */
	maxPreviewTextChars?: number;
	/** Default retention limits used by `cleanup()` and optional auto-cleanup on save. */
	defaultCleanup?: ArtifactCleanupOptions;
	/** Trigger automatic cleanup whenever total stored files exceed this threshold. */
	autoCleanupThresholdFiles?: number;
}

const MIME_EXTENSION_MAP: Record<string, string> = {
	'image/png': 'png',
	'image/jpeg': 'jpg',
	'image/jpg': 'jpg',
	'image/webp': 'webp',
	'text/plain': 'txt',
	'text/html': 'html',
	'text/markdown': 'md',
	'application/json': 'json',
	'application/octet-stream': 'bin',
};

function inferExtension(mimeType: string, explicit?: string): string {
	if (explicit) {
		return explicit.replace(/^\.+/, '');
	}
	return MIME_EXTENSION_MAP[mimeType.toLowerCase()] ?? 'bin';
}

function isTextMime(mimeType: string): boolean {
	const lower = mimeType.toLowerCase();
	return (
		lower.startsWith('text/') ||
		lower === 'application/json' ||
		lower.endsWith('+json') ||
		lower.endsWith('+xml')
	);
}

/**
 * Local disk-backed artifact store with SHA-256 indexing, optional lightweight previews,
 * and automatic age/count/size cleanup.
 */
export class LocalArtifactStore implements ArtifactStore {
	public readonly artifactsDir: string;
	private readonly deduplicate: boolean;
	private readonly maxInlinePreviewBytes: number;
	private readonly maxPreviewTextChars: number;
	private readonly defaultCleanup?: ArtifactCleanupOptions;
	private readonly autoCleanupThresholdFiles?: number;

	private readonly byId = new Map<string, ToolArtifact>();
	private readonly bySha256 = new Map<string, Set<string>>();
	private dirReady = false;

	constructor(options: LocalArtifactStoreOptions = {}) {
		this.artifactsDir = options.artifactsDir
			? path.resolve(options.artifactsDir)
			: path.join(os.tmpdir(), 'codewiz-artifacts');
		this.deduplicate = options.deduplicate ?? true;
		this.maxInlinePreviewBytes = options.maxInlinePreviewBytes ?? 48 * 1024;
		this.maxPreviewTextChars = options.maxPreviewTextChars ?? 600;
		this.defaultCleanup = options.defaultCleanup;
		this.autoCleanupThresholdFiles = options.autoCleanupThresholdFiles;
	}

	private async ensureDir(): Promise<void> {
		if (!this.dirReady) {
			await fs.mkdir(this.artifactsDir, { recursive: true });
			this.dirReady = true;
		}
	}

	private indexArtifact(artifact: ToolArtifact): void {
		this.byId.set(artifact.id, artifact);
		let ids = this.bySha256.get(artifact.sha256);
		if (!ids) {
			ids = new Set<string>();
			this.bySha256.set(artifact.sha256, ids);
		}
		ids.add(artifact.id);
	}

	private unindexArtifact(artifact: ToolArtifact): void {
		this.byId.delete(artifact.id);
		const ids = this.bySha256.get(artifact.sha256);
		if (ids) {
			ids.delete(artifact.id);
			if (ids.size === 0) {
				this.bySha256.delete(artifact.sha256);
			}
		}
	}

	private buildPreview(
		buffer: Buffer,
		input: SaveArtifactInput,
	): Pick<ToolArtifact, 'previewBase64' | 'previewMimeType' | 'previewText'> {
		if (!input.includePreview) {
			return {};
		}
		if (isTextMime(input.mimeType) || input.kind === 'dom_snapshot' || input.kind === 'text') {
			const raw = buffer.toString('utf8');
			const previewText =
				raw.length > this.maxPreviewTextChars ? `${raw.slice(0, this.maxPreviewTextChars)}…` : raw;
			return { previewText };
		}
		if (buffer.byteLength <= this.maxInlinePreviewBytes) {
			return {
				previewBase64: buffer.toString('base64'),
				previewMimeType: input.mimeType,
			};
		}
		return {};
	}

	async save(input: SaveArtifactInput): Promise<ToolArtifact> {
		await this.ensureDir();

		const buffer =
			typeof input.data === 'string'
				? Buffer.from(input.data, 'utf8')
				: Buffer.isBuffer(input.data)
					? input.data
					: Buffer.from(input.data.buffer, input.data.byteOffset, input.data.byteLength);

		const sha256 = createHash('sha256').update(buffer).digest('hex');
		const createdAt = Date.now();
		const preview = this.buildPreview(buffer, input);

		if (this.deduplicate) {
			const existing = this.getBySha256(sha256);
			if (existing && existing.mimeType === input.mimeType) {
				try {
					await fs.access(existing.path);
					const updated: ToolArtifact = {
						...existing,
						label: input.label ?? existing.label,
						width: input.width ?? existing.width,
						height: input.height ?? existing.height,
						logicalWidth: input.logicalWidth ?? existing.logicalWidth,
						logicalHeight: input.logicalHeight ?? existing.logicalHeight,
						scaleFactor: input.scaleFactor ?? existing.scaleFactor,
						metadata: input.metadata
							? { ...existing.metadata, ...input.metadata }
							: existing.metadata,
						...preview,
					};
					this.byId.set(existing.id, updated);
					return updated;
				} catch {
					// Underlying file was externally deleted; rewrite below.
					this.unindexArtifact(existing);
				}
			}
		}

		const ext = inferExtension(input.mimeType, input.extension);
		const id = `art_${createdAt.toString(36)}_${randomBytes(4).toString('hex')}`;
		const fileName = `${id}_${sha256.slice(0, 12)}.${ext}`;
		const filePath = path.join(this.artifactsDir, fileName);
		const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`;

		await fs.writeFile(tmpPath, buffer);
		await fs.rename(tmpPath, filePath);

		const artifact: ToolArtifact = {
			id,
			kind: input.kind,
			mimeType: input.mimeType,
			path: filePath,
			sizeBytes: buffer.byteLength,
			sha256,
			createdAt,
			...(input.label !== undefined ? { label: input.label } : {}),
			...(input.width !== undefined ? { width: input.width } : {}),
			...(input.height !== undefined ? { height: input.height } : {}),
			...(input.logicalWidth !== undefined ? { logicalWidth: input.logicalWidth } : {}),
			...(input.logicalHeight !== undefined ? { logicalHeight: input.logicalHeight } : {}),
			...(input.scaleFactor !== undefined ? { scaleFactor: input.scaleFactor } : {}),
			...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
			...preview,
		};

		this.indexArtifact(artifact);

		if (
			this.autoCleanupThresholdFiles &&
			this.byId.size > this.autoCleanupThresholdFiles &&
			this.defaultCleanup
		) {
			await this.cleanup(this.defaultCleanup);
		}

		return artifact;
	}

	get(id: string): ToolArtifact | undefined {
		return this.byId.get(id);
	}

	getBySha256(sha256: string): ToolArtifact | undefined {
		const ids = this.bySha256.get(sha256);
		if (!ids || ids.size === 0) {
			return undefined;
		}
		for (const id of ids) {
			const item = this.byId.get(id);
			if (item) {
				return item;
			}
		}
		return undefined;
	}

	list(filter?: { kind?: ToolArtifactKind }): ToolArtifact[] {
		const items = [...this.byId.values()];
		if (!filter?.kind) {
			return items.sort((a, b) => a.createdAt - b.createdAt);
		}
		return items
			.filter((item) => item.kind === filter.kind)
			.sort((a, b) => a.createdAt - b.createdAt);
	}

	async readBuffer(id: string): Promise<Buffer | undefined> {
		const artifact = this.byId.get(id);
		if (!artifact) {
			return undefined;
		}
		try {
			return await fs.readFile(artifact.path);
		} catch {
			return undefined;
		}
	}

	async delete(id: string): Promise<boolean> {
		const artifact = this.byId.get(id);
		if (!artifact) {
			return false;
		}
		this.unindexArtifact(artifact);

		// Only unlink file if no other indexed record references the same physical path.
		const stillReferenced = [...this.byId.values()].some((a) => a.path === artifact.path);
		if (!stillReferenced) {
			try {
				await fs.unlink(artifact.path);
			} catch {
				// Ignore ENOENT
			}
		}
		return true;
	}

	async cleanup(options?: ArtifactCleanupOptions): Promise<ArtifactCleanupResult> {
		const opts = options ?? this.defaultCleanup ?? {};
		const now = Date.now();
		const sorted = this.list(); // oldest first

		const removedIds: string[] = [];
		let removedBytes = 0;

		const remaining: ToolArtifact[] = [];
		for (const item of sorted) {
			if (opts.maxAgeMs !== undefined && now - item.createdAt > opts.maxAgeMs) {
				await this.delete(item.id);
				removedIds.push(item.id);
				removedBytes += item.sizeBytes;
			} else {
				remaining.push(item);
			}
		}

		let totalBytes = remaining.reduce((sum, item) => sum + item.sizeBytes, 0);

		while (
			remaining.length > 0 &&
			((opts.maxFiles !== undefined && remaining.length > opts.maxFiles) ||
				(opts.maxTotalBytes !== undefined && totalBytes > opts.maxTotalBytes))
		) {
			const oldest = remaining.shift()!;
			await this.delete(oldest.id);
			removedIds.push(oldest.id);
			removedBytes += oldest.sizeBytes;
			totalBytes -= oldest.sizeBytes;
		}

		return {
			removedIds,
			removedBytes,
			remainingFiles: remaining.length,
			remainingBytes: totalBytes,
		};
	}

	async dispose(): Promise<void> {
		if (this.defaultCleanup) {
			await this.cleanup(this.defaultCleanup);
		}
	}
}
