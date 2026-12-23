import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type {
	ContextHubPatch,
	ContextItem,
	ContextRule,
	ContextUpdatedEvent,
	EditorSyncPayload,
	SwarmBackend,
	UnifiedContextHubState,
} from '@codewiz/shared';

const execFileAsync = promisify(execFile);
const BLOB_INLINE_THRESHOLD = 8_192;

export interface UnifiedContextHubOptions {
	workspaceRoot: string;
	storageDir?: string;
	onUpdate?: (event: ContextUpdatedEvent) => void;
}

export class UnifiedContextHub {
	private state: UnifiedContextHubState;
	private readonly stateFile?: string;
	private readonly blobsDir?: string;
	private readonly memoryBlobs = new Map<string, Buffer>();
	private writeChain: Promise<void> = Promise.resolve();
	private initialized = false;

	public constructor(private readonly options: UnifiedContextHubOptions) {
		const now = Date.now();
		this.state = {
			version: 1,
			workspaceRoot: path.resolve(options.workspaceRoot),
			activeWorktrees: [],
			globalRules: [],
			pinnedItems: [],
			sharedMemory: [],
			environment: {
				dirtyFiles: [],
			},
			runtimeDefaults: {
				coordinatorBackend: 'pi',
				defaultModels: {},
				enabledToolPacks: ['terminal', 'workspace-fs', 'swarm', 'browser', 'computer', 'skydive'],
				checkpointEnabled: true,
			},
			updatedAt: now,
		};
		if (options.storageDir) {
			this.stateFile = path.join(options.storageDir, 'context-hub.json');
			this.blobsDir = path.join(options.storageDir, 'blobs');
		}
	}

	public async init(): Promise<UnifiedContextHubState> {
		if (this.initialized) {
			return this.getState();
		}
		this.initialized = true;

		if (this.stateFile) {
			try {
				const raw = await fs.readFile(this.stateFile, 'utf8');
				const parsed = JSON.parse(raw) as Partial<UnifiedContextHubState>;
				if (parsed && typeof parsed.version === 'number') {
					this.state = {
						...this.state,
						...parsed,
						workspaceRoot: path.resolve(this.options.workspaceRoot),
						environment: {
							dirtyFiles: [],
							...(parsed.environment ?? {}),
						},
						runtimeDefaults: {
							...this.state.runtimeDefaults,
							...(parsed.runtimeDefaults ?? {}),
						},
					};
				}
			} catch {
				// First boot or unreadable state file
			}
		}

		await this.discoverAgentsInstructions();
		await this.refreshGitEnvironment();
		await this.persist();
		return this.getState();
	}

	public getVersion(): number {
		return this.state.version;
	}

	public getState(): UnifiedContextHubState {
		return structuredClone(this.state);
	}

	public async storeBlob(data: Buffer | string): Promise<{ blobId: string; bytes: number }> {
		const buffer = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
		const blobId = crypto.createHash('sha256').update(buffer).digest('hex');
		if (this.blobsDir) {
			await fs.mkdir(this.blobsDir, { recursive: true });
			const blobPath = path.join(this.blobsDir, `${blobId}.blob`);
			try {
				await fs.access(blobPath);
			} catch {
				const tmp = `${blobPath}.${process.pid}.${Date.now()}.tmp`;
				await fs.writeFile(tmp, buffer);
				await fs.rename(tmp, blobPath);
			}
		} else {
			this.memoryBlobs.set(blobId, buffer);
		}
		return { blobId, bytes: buffer.length };
	}

	public async readBlob(blobId: string): Promise<Buffer | undefined> {
		if (!/^[a-f0-9]{64}$/i.test(blobId)) {
			return undefined;
		}
		if (this.blobsDir) {
			try {
				return await fs.readFile(path.join(this.blobsDir, `${blobId}.blob`));
			} catch {
				return undefined;
			}
		}
		return this.memoryBlobs.get(blobId);
	}

	public async patch(patch: ContextHubPatch): Promise<ContextUpdatedEvent> {
		if (typeof patch.expectedVersion === 'number' && patch.expectedVersion !== this.state.version) {
			throw new Error(
				`ContextHub 版本冲突：期望 ${patch.expectedVersion}，当前为 ${this.state.version}`,
			);
		}

		const changed = new Set<ContextUpdatedEvent['changedSections'][number]>();

		if (patch.removeRuleIds?.length) {
			const removeSet = new Set(patch.removeRuleIds);
			this.state.globalRules = this.state.globalRules.filter((rule) => !removeSet.has(rule.id));
			changed.add('globalRules');
		}
		if (patch.upsertRules?.length) {
			const byId = new Map(this.state.globalRules.map((rule) => [rule.id, rule]));
			for (const rule of patch.upsertRules) {
				byId.set(rule.id, { ...rule, updatedAt: rule.updatedAt || Date.now() });
			}
			this.state.globalRules = [...byId.values()];
			changed.add('globalRules');
		}

		if (patch.clearItems) {
			this.state.pinnedItems = [];
			changed.add('pinnedItems');
		}
		if (patch.removeItemIds?.length) {
			const removeSet = new Set(patch.removeItemIds);
			this.state.pinnedItems = this.state.pinnedItems.filter((item) => !removeSet.has(item.id));
			changed.add('pinnedItems');
		}
		if (patch.upsertItems?.length) {
			const byId = new Map(this.state.pinnedItems.map((item) => [item.id, item]));
			for (const rawItem of patch.upsertItems) {
				const normalized = await this.offloadLargePreview(rawItem);
				byId.set(normalized.id, normalized);
			}
			this.state.pinnedItems = [...byId.values()];
			changed.add('pinnedItems');
		}

		if (patch.removeMemoryKeys?.length) {
			const removeSet = new Set(patch.removeMemoryKeys);
			this.state.sharedMemory = this.state.sharedMemory.filter(
				(entry) => !removeSet.has(entry.key),
			);
			changed.add('sharedMemory');
		}
		if (patch.upsertMemory?.length) {
			const byKey = new Map(this.state.sharedMemory.map((entry) => [entry.key, entry]));
			for (const entry of patch.upsertMemory) {
				byKey.set(entry.key, { ...entry, updatedAt: entry.updatedAt || Date.now() });
			}
			this.state.sharedMemory = [...byKey.values()];
			changed.add('sharedMemory');
		}

		if (patch.environment) {
			this.state.environment = {
				...this.state.environment,
				...patch.environment,
			};
			changed.add('environment');
		}

		if (patch.runtimeDefaults) {
			this.state.runtimeDefaults = {
				...this.state.runtimeDefaults,
				...patch.runtimeDefaults,
				defaultModels: {
					...this.state.runtimeDefaults.defaultModels,
					...(patch.runtimeDefaults.defaultModels ?? {}),
				},
			};
			changed.add('runtimeDefaults');
		}

		this.state.version += 1;
		this.state.updatedAt = Date.now();
		await this.persist();

		const event: ContextUpdatedEvent = {
			version: this.state.version,
			updatedAt: this.state.updatedAt,
			changedSections: [...changed],
			state: this.getState(),
		};
		this.options.onUpdate?.(event);
		return event;
	}

	public async editorSync(payload: EditorSyncPayload): Promise<ContextUpdatedEvent> {
		return this.patch({
			environment: {
				activeEditor: payload.activeEditor,
			},
			upsertItems: payload.items?.map((item) => ({
				...item,
				source: item.source ?? payload.source,
			})),
		});
	}

	public async setActiveWorktrees(
		worktrees: Array<{ member: string; path: string; branch: string }>,
	): Promise<ContextUpdatedEvent> {
		this.state.activeWorktrees = worktrees;
		this.state.version += 1;
		this.state.updatedAt = Date.now();
		await this.persist();
		const event: ContextUpdatedEvent = {
			version: this.state.version,
			updatedAt: this.state.updatedAt,
			changedSections: ['activeWorktrees'],
			state: this.getState(),
		};
		this.options.onUpdate?.(event);
		return event;
	}

	/**
	 * Project UnifiedContextHub state into a compact backend-specific prompt block.
	 * When `sinceVersion === state.version`, returns an empty string so unchanged context
	 * does not waste tokens on repeated member wakeups.
	 */
	public projectForBackend(backend: SwarmBackend, sinceVersion = 0): string {
		if (sinceVersion >= this.state.version) {
			return '';
		}
		const sections: string[] = [
			`[UnifiedContextHub v${this.state.version} | backend=${backend} | workspace=${this.state.workspaceRoot}]`,
		];

		if (this.state.environment.gitBranch) {
			sections.push(
				`Git: branch=${this.state.environment.gitBranch} head=${this.state.environment.headCommit?.slice(0, 7) ?? 'unknown'} dirty=${this.state.environment.dirtyFiles.length}`,
			);
		}
		if (this.state.environment.activeEditor) {
			const ed = this.state.environment.activeEditor;
			sections.push(
				`ActiveEditor: ${ed.path}${ed.lineStart ? `:${ed.lineStart}-${ed.lineEnd ?? ed.lineStart}` : ''}${ed.dirty ? ' [unsaved]' : ''}`,
			);
		}

		const enabledRules = this.state.globalRules.filter((rule) => rule.enabled);
		if (enabledRules.length > 0) {
			sections.push(
				`## Global Rules\n${enabledRules
					.map((rule) => `- [${rule.source}] ${rule.title}:\n${rule.content.slice(0, 2_000)}`)
					.join('\n')}`,
			);
		}

		if (this.state.sharedMemory.length > 0) {
			sections.push(
				`## Shared Swarm Memory\n${this.state.sharedMemory
					.map((m) => `- ${m.key}: ${m.value} (by ${m.updatedBy})`)
					.join('\n')}`,
			);
		}

		if (this.state.pinnedItems.length > 0) {
			sections.push(
				`## Pinned Context Items\n${this.state.pinnedItems
					.map((item) => {
						const loc = item.path
							? ` (${item.path}${item.lineStart ? `:${item.lineStart}-${item.lineEnd ?? item.lineStart}` : ''})`
							: '';
						const blob = item.blobId ? ` [blob:${item.blobId.slice(0, 12)}]` : '';
						const preview = item.inlinePreview
							? `\n  ${item.inlinePreview.slice(0, 800).replace(/\n/g, '\n  ')}`
							: '';
						return `- [${item.kind}] ${item.label}${loc}${blob}${preview}`;
					})
					.join('\n')}`,
			);
		}

		return sections.join('\n\n');
	}

	private async offloadLargePreview(item: ContextItem): Promise<ContextItem> {
		if (
			item.inlinePreview &&
			Buffer.byteLength(item.inlinePreview, 'utf8') > BLOB_INLINE_THRESHOLD
		) {
			const { blobId } = await this.storeBlob(item.inlinePreview);
			return {
				...item,
				blobId,
				contentHash: blobId,
				inlinePreview: item.inlinePreview.slice(0, 2_000),
				truncated: true,
			};
		}
		return item;
	}

	private async discoverAgentsInstructions(): Promise<void> {
		const candidates: Array<{
			id: string;
			source: ContextRule['source'];
			title: string;
			file: string;
		}> = [
			{
				id: 'auto:workspace-agents-md',
				source: 'AGENTS.md',
				title: '工作区 AGENTS.md',
				file: path.join(this.state.workspaceRoot, 'AGENTS.md'),
			},
			{
				id: 'auto:user-pi-agents-md',
				source: 'user',
				title: '用户级 Pi AGENTS.md',
				file: path.join(homedir(), '.pi', 'agent', 'AGENTS.md'),
			},
		];

		for (const candidate of candidates) {
			try {
				const content = (await fs.readFile(candidate.file, 'utf8')).trim();
				if (!content) {
					continue;
				}
				const existing = this.state.globalRules.find((rule) => rule.id === candidate.id);
				if (existing) {
					existing.content = content;
					existing.path = candidate.file;
					existing.updatedAt = Date.now();
				} else {
					this.state.globalRules.push({
						id: candidate.id,
						source: candidate.source,
						title: candidate.title,
						content,
						path: candidate.file,
						enabled: true,
						updatedAt: Date.now(),
					});
				}
			} catch {
				// File absent
			}
		}
	}

	private async refreshGitEnvironment(): Promise<void> {
		try {
			const [branchOut, headOut, statusOut] = await Promise.all([
				execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
					cwd: this.state.workspaceRoot,
				}),
				execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: this.state.workspaceRoot }),
				execFileAsync('git', ['status', '--porcelain'], { cwd: this.state.workspaceRoot }),
			]);
			this.state.environment.gitBranch = branchOut.stdout.trim();
			this.state.environment.headCommit = headOut.stdout.trim();
			this.state.environment.dirtyFiles = statusOut.stdout
				.split(/\r?\n/)
				.map((line) => line.slice(3).trim())
				.filter(Boolean);
		} catch {
			// Non-git workspace
		}
	}

	private async persist(): Promise<void> {
		if (!this.stateFile) {
			return;
		}
		const serialized = JSON.stringify(this.state, null, 2);
		const filePath = this.stateFile;
		this.writeChain = this.writeChain
			.catch(() => undefined)
			.then(async () => {
				await fs.mkdir(path.dirname(filePath), { recursive: true });
				const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
				await fs.writeFile(tmp, serialized, 'utf8');
				await fs.rename(tmp, filePath);
			});
		return this.writeChain;
	}
}
