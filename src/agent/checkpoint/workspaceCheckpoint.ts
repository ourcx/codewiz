import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readlink,
	realpath,
	readdir,
	rm,
	symlink,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
/**
 * 保护的 ignored 路径最大字节数。
 */
const MAX_PROTECTED_IGNORED_BYTES = 64 * 1024 * 1024;
/**
 * 保护的 ignored 路径最大文件数。
 */
const MAX_PROTECTED_IGNORED_FILES = 5_000;
/**
 * 保护的 ignored 路径最大目录数。
 */
const MAX_FILESYSTEM_SNAPSHOT_BYTES = 512 * 1024 * 1024;
/**
 * 保护的 ignored 路径最大目录数。
 */
const MAX_FILESYSTEM_SNAPSHOT_ENTRIES = 50_000;
/**
 * 可处置的 ignored 路径。
 */
const DISPOSABLE_IGNORED_DIRECTORIES = new Set([
	'node_modules',
	'dist',
	'build',
	'out',
	'coverage',
	'.cache',
	'.turbo',
	'.next',
	'.nuxt',
	'.parcel-cache',
]);

type IgnoredEntry =
	| { type: 'directory'; mode: number }
	| { type: 'file'; size: number; mode: number; sha256: string }
	| { type: 'symlink'; target: string };

interface IgnoredSnapshot {
	entries: Record<string, IgnoredEntry>;
	protectedRoots: string[];
	excludedRoots: string[];
	backupDirectory?: string;
}

export interface WorkspaceCheckpoint {
	// 与 chatId 对齐，便于把快照、埋点和一轮 Agent 执行串起来。
	id: string;
	// 使用 realpath 后的仓库根路径，避免 macOS /var 与 /private/var 导致边界判断不一致。
	workspaceRoot: string;
	// Git 根使用高效 tree 后端；非 Git 或仓库子目录自动回退到纯文件系统后端。
	backend: 'git' | 'filesystem';
	// 本轮开始时工作树对应的 Git tree 对象 ID，而不是 commit 或分支引用。
	tree: string;
	createdAt: number;
	completedAt?: number;
	// 用户问题的单行摘要，用于 UI 识别“回到哪一轮之前”，不参与文件恢复。
	label: string;
	// complete 阶段通过比较前后 tree ID 得出，false 时无需向用户展示回退按钮。
	changed: boolean;
	// 本轮结束时的完整工作树 tree。回退前必须仍处于该 tree，防止覆盖后续轮次或外部落盘修改。
	completedTree?: string;
	// Git 无法表达 ignored 文件内容，因此为重要 ignored 路径保存独立清单和基线备份。
	ignoredBefore?: IgnoredSnapshot;
	ignoredAfter?: IgnoredSnapshot;
	filesystemBefore?: IgnoredSnapshot;
	filesystemAfter?: IgnoredSnapshot;
	protectedEntries: number;
	excludedRoots: string[];
	status: 'capturing' | 'ready' | 'restored' | 'unavailable';
	reason?: string;
}

export interface RollbackPreview {
	// safe 表示当前磁盘仍等于最新 checkpoint 完成态，不会覆盖额外的外部修改。
	safe: boolean;
	// 回退会还原的文件；Git 后端包含 Git 可见文件和受保护 ignored 文件。
	affectedFiles: string[];
	// 完成 checkpoint 后新增的文件修改；存在时禁止回退，避免静默覆盖。
	conflictingFiles: string[];
	// 可重建目录不会逐轮复制，必须在确认文案中显式展示这一能力边界。
	excludedIgnoredRoots: string[];
}

/**
 * 管理当前扩展会话中的轮次级工作树快照。
 *
 * 设计要点：
 * 1. Git 根目录使用临时 index + tree，不调用 stash/reset，也不改真实 `.git/index`；
 * 2. 非 Git 工作区和仓库子目录使用纯文件系统快照，不再把 Git 作为回退前置条件；
 * 3. Git tree 之外备份受保护 ignored 文件；大型依赖和构建目录明确排除；
 * 4. 两种后端都保存文件、目录、权限和符号链接，但不跟随链接到工作区外；
 * 5. 回退不修改 commit、branch、remote 等仓库元数据；
 * 6. 回退只允许当前磁盘仍等于最新已完成轮次；外部落盘修改会阻断回退。
 *    这样不会把“回退”变成覆盖他人工作或后续会话结果的数据丢失入口。
 */
export class WorkspaceCheckpointManager {
	private checkpoints: WorkspaceCheckpoint[] = [];

	list(): WorkspaceCheckpoint[] {
		// 返回数组副本，避免 UI 状态组装逻辑直接增删内部队列。
		return [...this.checkpoints];
	}

	async discard(id: string): Promise<void> {
		const checkpoint = this.checkpoints.find((item) => item.id === id);
		if (checkpoint) {
			this.checkpoints = this.checkpoints.filter((item) => item.id !== id);
			await cleanupCheckpoint(checkpoint);
		}
	}

	/**
	 * 开始捕获工作树快照。
	 * @param workspaceRoot 工作区根路径
	 * @param id 检查点 ID
	 * @param label 检查点标签
	 * @returns 检查点
	 */
	async begin(workspaceRoot: string, id: string, label = ''): Promise<WorkspaceCheckpoint> {
		try {
			const root = await realpath(path.resolve(workspaceRoot));
			const gitRoot = await tryResolveGitRoot(root);
			// 需要区分有 git 的环境和没有 git 的环境
			const backend = gitRoot === root ? 'git' : 'filesystem';
			let tree: string;
			let ignoredBefore: IgnoredSnapshot | undefined;
			let filesystemBefore: IgnoredSnapshot | undefined;
			if (backend === 'git') {
				// 临时 index 只能快照父仓库中的 gitlink，无法保存子模块工作树内容。
				// 与其提供不完整的回退，不如在含子模块仓库中明确关闭该能力。
				await assertNoSubmodules(root);
				tree = await captureWorktree(root);
				ignoredBefore = await captureIgnoredSnapshot(root, true);
			} else {
				// 非 Git 工作区或只打开了仓库子目录时，不能操作上层仓库 tree，
				// 改用当前 workspaceRoot 自身的纯文件系统快照。
				filesystemBefore = await captureFilesystemSnapshot(root, true);
				tree = snapshotDigest(filesystemBefore);
			}
			const baseline = ignoredBefore ?? filesystemBefore;
			if (!baseline) {
				throw new Error('workspace snapshot baseline is unavailable');
			}
			const checkpoint: WorkspaceCheckpoint = {
				id,
				workspaceRoot: root,
				backend,
				tree,
				createdAt: Date.now(),
				label: normalizeLabel(label),
				changed: false,
				ignoredBefore,
				filesystemBefore,
				protectedEntries: Object.keys(baseline.entries).length,
				excludedRoots: baseline.excludedRoots,
				status: 'capturing',
			};
			// 只保留最近 20 轮。被淘汰快照的 ignored 备份必须同步清理，避免临时目录泄漏。
			const next = [...this.checkpoints, checkpoint];
			const evicted = next.slice(0, Math.max(0, next.length - 20));
			this.checkpoints = next.slice(-20);
			await Promise.all(evicted.map(cleanupCheckpoint));
			return checkpoint;
		} catch (error) {
			// 快照失败不伪装成成功：保留 unavailable 记录，让 UI 明确提示本轮不能回退。
			const checkpoint: WorkspaceCheckpoint = {
				id,
				workspaceRoot: path.resolve(workspaceRoot),
				backend: 'filesystem',
				tree: '',
				createdAt: Date.now(),
				label: normalizeLabel(label),
				changed: false,
				protectedEntries: 0,
				excludedRoots: [],
				status: 'unavailable',
				reason: error instanceof Error ? error.message : String(error),
			};
			this.checkpoints = [...this.checkpoints, checkpoint].slice(-20);
			return checkpoint;
		}
	}

	/**
	 * 完成工作树快照。
	 * @param id 检查点 ID
	 * @returns 检查点
	 */
	async complete(id: string): Promise<WorkspaceCheckpoint | undefined> {
		const checkpoint = this.checkpoints.find((item) => item.id === id);
		if (!checkpoint || checkpoint.status === 'unavailable') {
			return checkpoint;
		}
		try {
			const ignoredAfter =
				checkpoint.backend === 'git'
					? await captureIgnoredSnapshot(checkpoint.workspaceRoot, false)
					: undefined;
			const filesystemAfter =
				checkpoint.backend === 'filesystem'
					? await captureFilesystemSnapshot(checkpoint.workspaceRoot, false)
					: undefined;
			const currentTree =
				checkpoint.backend === 'git'
					? await captureWorktree(checkpoint.workspaceRoot)
					: snapshotDigest(filesystemAfter);
			const currentSupplemental = ignoredAfter ?? filesystemAfter;
			const baselineSupplemental = checkpoint.ignoredBefore ?? checkpoint.filesystemBefore;
			return this.update(id, {
				changed:
					currentTree !== checkpoint.tree ||
					!ignoredSnapshotsEqual(baselineSupplemental, currentSupplemental),
				completedTree: currentTree,
				completedAt: Date.now(),
				ignoredAfter,
				filesystemAfter,
				excludedRoots: uniqueSorted([
					...checkpoint.excludedRoots,
					...(currentSupplemental?.excludedRoots ?? []),
				]),
				status: 'ready',
			});
		} catch (error) {
			return this.update(id, {
				status: 'unavailable',
				reason: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * 预览回退。
	 * @param id 检查点 ID
	 * @returns 回退预览
	 */
	async previewRollback(id: string): Promise<RollbackPreview> {
		const checkpoint = this.requireReadyCheckpoint(id);
		const latest = this.latestCompletedCheckpoint();
		const current = await captureCurrentState(latest);
		const targetBaseline = checkpoint.ignoredBefore ?? checkpoint.filesystemBefore;
		const affectedFiles =
			checkpoint.backend === 'git'
				? uniqueSorted([
						...(await diffTreeNames(checkpoint.workspaceRoot, checkpoint.tree, current.tree)),
						...diffIgnoredSnapshots(targetBaseline, current.snapshot),
					])
				: diffIgnoredSnapshots(targetBaseline, current.snapshot);
		if (
			current.tree === latest.completedTree &&
			ignoredSnapshotsEqual(latest.supplementalAfter, current.snapshot)
		) {
			return {
				safe: true,
				affectedFiles,
				conflictingFiles: [],
				excludedIgnoredRoots: uniqueSorted([
					...(targetBaseline?.excludedRoots ?? []),
					...current.snapshot.excludedRoots,
				]),
			};
		}
		const conflictingFiles =
			latest.backend === 'git'
				? uniqueSorted([
						...(await diffTreeNames(latest.workspaceRoot, latest.completedTree, current.tree)),
						...diffIgnoredSnapshots(latest.supplementalAfter, current.snapshot),
					])
				: diffIgnoredSnapshots(latest.supplementalAfter, current.snapshot);
		return {
			safe: false,
			affectedFiles,
			conflictingFiles,
			excludedIgnoredRoots: uniqueSorted([
				...(targetBaseline?.excludedRoots ?? []),
				...current.snapshot.excludedRoots,
			]),
		};
	}

	/**
	 * 回退工作树快照。
	 * @param id 检查点 ID
	 * @returns 检查点
	 */
	async rollback(id: string): Promise<WorkspaceCheckpoint> {
		const checkpoint = this.requireReadyCheckpoint(id);
		const latest = this.latestCompletedCheckpoint();
		const current = await captureCurrentState(latest);
		if (
			current.tree !== latest.completedTree ||
			!ignoredSnapshotsEqual(latest.supplementalAfter, current.snapshot)
		) {
			const conflicts =
				latest.backend === 'git'
					? uniqueSorted([
							...(await diffTreeNames(latest.workspaceRoot, latest.completedTree, current.tree)),
							...diffIgnoredSnapshots(latest.supplementalAfter, current.snapshot),
						])
					: diffIgnoredSnapshots(latest.supplementalAfter, current.snapshot);
			throw new Error(
				`workspace changed after the latest checkpoint; rollback refused to protect: ${formatFileList(
					conflicts,
				)}`,
			);
		}
		const targetBaseline = checkpoint.ignoredBefore ?? checkpoint.filesystemBefore;
		assertIgnoredRestoreSafe(targetBaseline, current.snapshot);

		if (checkpoint.backend === 'git') {
			const { indexPath, cleanup } = await createTemporaryIndex();
			try {
				await populateIndexFromWorktree(checkpoint.workspaceRoot, indexPath);
				await runGit(
					checkpoint.workspaceRoot,
					['read-tree', '--reset', '-u', checkpoint.tree],
					indexPath,
				);
				await restoreIgnoredSnapshot(
					checkpoint.workspaceRoot,
					checkpoint.ignoredBefore,
					current.snapshot,
				);
			} finally {
				await cleanup();
			}
		} else {
			await restoreIgnoredSnapshot(
				checkpoint.workspaceRoot,
				checkpoint.filesystemBefore,
				current.snapshot,
			);
		}

		const selectedIndex = this.checkpoints.findIndex((item) => item.id === id);
		const removed = this.checkpoints.slice(selectedIndex);
		this.checkpoints = this.checkpoints.slice(0, selectedIndex);
		await Promise.all(removed.map(cleanupCheckpoint));
		return { ...checkpoint, changed: false, status: 'restored' };
	}

	/**
	 * 释放所有资源。
	 */
	async dispose(): Promise<void> {
		const checkpoints = this.checkpoints;
		this.checkpoints = [];
		await Promise.all(checkpoints.map(cleanupCheckpoint));
	}

	private requireReadyCheckpoint(
		id: string,
	): WorkspaceCheckpoint & { tree: string; completedTree: string } {
		const checkpoint = this.checkpoints.find((item) => item.id === id);
		if (
			!checkpoint ||
			checkpoint.status !== 'ready' ||
			!checkpoint.tree ||
			!checkpoint.completedTree
		) {
			throw new Error('checkpoint is not available for rollback');
		}
		return {
			...checkpoint,
			tree: checkpoint.tree,
			completedTree: checkpoint.completedTree,
		};
	}

	/**
	 * 获取最新完成的工作树快照。
	 * @returns 最新完成的工作树快照
	 */
	private latestCompletedCheckpoint(): WorkspaceCheckpoint & {
		completedTree: string;
		supplementalAfter: IgnoredSnapshot;
	} {
		const checkpoint = [...this.checkpoints]
			.reverse()
			.find(
				(item) =>
					item.status === 'ready' &&
					Boolean(item.completedTree) &&
					Boolean(item.ignoredAfter ?? item.filesystemAfter),
			);
		const supplementalAfter = checkpoint?.ignoredAfter ?? checkpoint?.filesystemAfter;
		if (!checkpoint?.completedTree || !supplementalAfter) {
			throw new Error('latest completed checkpoint is unavailable');
		}
		return {
			...checkpoint,
			completedTree: checkpoint.completedTree,
			supplementalAfter,
		};
	}

	/**
	 * 更新检查点状态。
	 * @param id 检查点 ID
	 * @param patch 要更新的字段
	 * @returns 更新后的检查点
	 */
	private update(
		id: string,
		patch: Partial<
			Pick<
				WorkspaceCheckpoint,
				| 'changed'
				| 'completedAt'
				| 'completedTree'
				| 'ignoredAfter'
				| 'filesystemAfter'
				| 'excludedRoots'
				| 'status'
				| 'reason'
			>
		>,
	): WorkspaceCheckpoint | undefined {
		let updated: WorkspaceCheckpoint | undefined;
		this.checkpoints = this.checkpoints.map((checkpoint) => {
			if (checkpoint.id !== id) {
				return checkpoint;
			}
			updated = { ...checkpoint, ...patch };
			return updated;
		});
		return updated;
	}
}

/**
 * 捕获当前工作树状态。
 * @param checkpoint 检查点
 * @returns 当前工作树状态
 */
async function captureCurrentState(checkpoint: WorkspaceCheckpoint): Promise<{
	tree: string;
	snapshot: IgnoredSnapshot;
}> {
	if (checkpoint.backend === 'git') {
		const snapshot = await captureIgnoredSnapshot(checkpoint.workspaceRoot, false);
		return {
			tree: await captureWorktree(checkpoint.workspaceRoot),
			snapshot,
		};
	}
	const snapshot = await captureFilesystemSnapshot(checkpoint.workspaceRoot, false);
	return {
		tree: snapshotDigest(snapshot),
		snapshot,
	};
}

/**
 * 尝试解析 Git 仓库目录。
 * @param workspaceRoot 工作目录根目录
 * @returns Git 仓库目录路径
 */
async function tryResolveGitRoot(workspaceRoot: string): Promise<string | undefined> {
	try {
		return await realpath(await runGit(workspaceRoot, ['rev-parse', '--show-toplevel']));
	} catch {
		return undefined;
	}
}

/**
 * 捕获文件系统快照。
 * @param workspaceRoot 工作目录根目录
 * @param withBackup 是否创建备份目录
 * @returns 文件系统快照
 */
async function captureFilesystemSnapshot(
	workspaceRoot: string,
	withBackup: boolean,
): Promise<IgnoredSnapshot> {
	const backupDirectory = withBackup
		? await mkdtemp(path.join(os.tmpdir(), 'codewiz-workspace-checkpoint-'))
		: undefined;
	const entries: Record<string, IgnoredEntry> = {};
	const excludedRoots: string[] = [];
	let entryCount = 0;
	let totalBytes = 0;

	try {
		const children = await readdir(workspaceRoot);
		for (const child of children) {
			await visitPath(path.join(workspaceRoot, child), toPosixPath(child));
		}
		return {
			entries,
			protectedRoots: ['.'],
			excludedRoots: uniqueSorted(excludedRoots),
			backupDirectory,
		};
	} catch (error) {
		if (backupDirectory) {
			await rm(backupDirectory, { recursive: true, force: true });
		}
		throw error;
	}

	async function visitPath(absolutePath: string, relativePath: string): Promise<void> {
		if (backupDirectory && path.resolve(absolutePath) === path.resolve(backupDirectory)) {
			return;
		}
		const stat = await lstat(absolutePath);
		if (path.basename(relativePath) === '.git') {
			excludedRoots.push(relativePath);
			return;
		}
		if (stat.isDirectory() && isDisposableIgnoredRoot(relativePath)) {
			excludedRoots.push(relativePath);
			return;
		}
		entryCount += 1;
		if (entryCount > MAX_FILESYSTEM_SNAPSHOT_ENTRIES) {
			throw new Error(`filesystem snapshot exceeds ${MAX_FILESYSTEM_SNAPSHOT_ENTRIES} entries`);
		}
		if (stat.isDirectory()) {
			entries[relativePath] = {
				type: 'directory',
				mode: stat.mode & 0o777,
			};
			for (const child of await readdir(absolutePath)) {
				await visitPath(
					path.join(absolutePath, child),
					toPosixPath(path.posix.join(relativePath, child)),
				);
			}
			return;
		}
		if (stat.isSymbolicLink()) {
			entries[relativePath] = {
				type: 'symlink',
				target: await readlink(absolutePath),
			};
			return;
		}
		if (!stat.isFile()) {
			throw new Error(`unsupported workspace file type: ${relativePath}`);
		}
		totalBytes += stat.size;
		if (totalBytes > MAX_FILESYSTEM_SNAPSHOT_BYTES) {
			throw new Error(`filesystem snapshot exceeds ${MAX_FILESYSTEM_SNAPSHOT_BYTES} bytes`);
		}
		const content = await readFile(absolutePath);
		entries[relativePath] = {
			type: 'file',
			size: stat.size,
			mode: stat.mode & 0o777,
			sha256: createHash('sha256').update(content).digest('hex'),
		};
		if (backupDirectory) {
			const backupPath = resolveBackupPath(backupDirectory, relativePath);
			await mkdir(path.dirname(backupPath), { recursive: true });
			await copyFile(
				absolutePath,
				backupPath,
				process.platform === 'darwin' ? constants.COPYFILE_FICLONE : 0,
			);
		}
	}
}

/**
 * 计算文件系统快照的哈希值。
 * @param snapshot 文件系统快照
 * @returns 文件系统快照的哈希值
 */
function snapshotDigest(snapshot: IgnoredSnapshot | undefined): string {
	if (!snapshot) {
		throw new Error('filesystem snapshot is unavailable');
	}
	return createHash('sha256').update(stableStringify(snapshot.entries)).digest('hex');
}

/**
 * 捕获保护的文件系统快照。
 * @param workspaceRoot 工作目录根目录
 * @param withBackup 是否创建备份目录
 * @returns 保护的文件系统快照
 */
async function captureIgnoredSnapshot(
	workspaceRoot: string,
	withBackup: boolean,
): Promise<IgnoredSnapshot> {
	const roots = await listIgnoredRoots(workspaceRoot);
	const protectedRoots = roots.filter((item) => !isDisposableIgnoredRoot(item));
	const excludedRoots = roots.filter(isDisposableIgnoredRoot);
	const backupDirectory = withBackup
		? await mkdtemp(path.join(os.tmpdir(), 'codewiz-ignored-checkpoint-'))
		: undefined;
	const entries: Record<string, IgnoredEntry> = {};
	let fileCount = 0;
	let totalBytes = 0;

	try {
		for (const relativeRoot of protectedRoots) {
			const absoluteRoot = resolveWorkspacePath(workspaceRoot, relativeRoot);
			await visitIgnoredPath(absoluteRoot, relativeRoot);
		}
		return {
			entries,
			protectedRoots,
			excludedRoots: uniqueSorted(excludedRoots),
			backupDirectory,
		};
	} catch (error) {
		if (backupDirectory) {
			await rm(backupDirectory, { recursive: true, force: true });
		}
		throw error;
	}

	async function visitIgnoredPath(absolutePath: string, relativePath: string): Promise<void> {
		const stat = await lstat(absolutePath);
		// 顶层 ignored 目录可能同时包含业务数据和可重建缓存。递归过程中再次分类，
		// 避免因为父目录受保护就把嵌套 node_modules/dist 一并复制进快照。
		if (stat.isDirectory() && isDisposableIgnoredRoot(relativePath)) {
			excludedRoots.push(relativePath);
			return;
		}
		fileCount += 1;
		if (fileCount > MAX_PROTECTED_IGNORED_FILES) {
			throw new Error(`protected ignored snapshot exceeds ${MAX_PROTECTED_IGNORED_FILES} entries`);
		}
		if (stat.isDirectory()) {
			entries[relativePath] = {
				type: 'directory',
				mode: stat.mode & 0o777,
			};
			const children = await readdir(absolutePath);
			for (const child of children) {
				await visitIgnoredPath(
					path.join(absolutePath, child),
					toPosixPath(path.posix.join(relativePath, child)),
				);
			}
			return;
		}

		if (stat.isSymbolicLink()) {
			entries[relativePath] = {
				type: 'symlink',
				target: await readlink(absolutePath),
			};
			return;
		}
		if (!stat.isFile()) {
			throw new Error(`unsupported ignored file type: ${relativePath}`);
		}

		totalBytes += stat.size;
		if (totalBytes > MAX_PROTECTED_IGNORED_BYTES) {
			throw new Error(`protected ignored snapshot exceeds ${MAX_PROTECTED_IGNORED_BYTES} bytes`);
		}
		const content = await readFile(absolutePath);
		entries[relativePath] = {
			type: 'file',
			size: stat.size,
			mode: stat.mode & 0o777,
			sha256: createHash('sha256').update(content).digest('hex'),
		};
		if (backupDirectory) {
			const backupPath = resolveBackupPath(backupDirectory, relativePath);
			await mkdir(path.dirname(backupPath), { recursive: true });
			await copyFile(
				absolutePath,
				backupPath,
				process.platform === 'darwin' ? constants.COPYFILE_FICLONE : 0,
			);
		}
	}
}

/**
 * 列出保护的文件系统根目录。
 * @param workspaceRoot 工作目录根目录
 * @returns 保护的文件系统根目录
 */
async function listIgnoredRoots(workspaceRoot: string): Promise<string[]> {
	const output = await runGit(workspaceRoot, [
		'ls-files',
		'--others',
		'--ignored',
		'--exclude-standard',
		'--directory',
		'-z',
	]);
	return uniqueSorted(
		output
			.split('\0')
			.map((item) => item.replace(/\/$/, ''))
			.filter(Boolean)
			.map(toPosixPath),
	);
}

/**
 * 判断是否为可重建的保护文件系统根目录。
 * @param relativePath 相对路径
 * @returns 是否为可重建的保护文件系统根目录
 */
function isDisposableIgnoredRoot(relativePath: string): boolean {
	return relativePath.split('/').some((segment) => DISPOSABLE_IGNORED_DIRECTORIES.has(segment));
}

function ignoredSnapshotsEqual(
	left: IgnoredSnapshot | undefined,
	right: IgnoredSnapshot | undefined,
): boolean {
	if (!left || !right) {
		return false;
	}
	return (
		stableStringify(left.entries) === stableStringify(right.entries) &&
		stableStringify(left.protectedRoots) === stableStringify(right.protectedRoots)
	);
}

/**
 * 计算保护的文件系统快照的差异。
 * @param from 域快照
 * @param to 目标快照
 * @returns 保护的文件系统快照的差异
 */
function diffIgnoredSnapshots(
	from: IgnoredSnapshot | undefined,
	to: IgnoredSnapshot | undefined,
): string[] {
	const fromEntries = from?.entries ?? {};
	const toEntries = to?.entries ?? {};
	return uniqueSorted(
		[...Object.keys(fromEntries), ...Object.keys(toEntries)].filter(
			(file) => stableStringify(fromEntries[file]) !== stableStringify(toEntries[file]),
		),
	);
}

/**
 * 恢复保护的文件系统快照。
 * @param workspaceRoot 工作目录根目录
 * @param target 目标快照
 * @param current 当前快照
 */
async function restoreIgnoredSnapshot(
	workspaceRoot: string,
	target: IgnoredSnapshot | undefined,
	current: IgnoredSnapshot,
): Promise<void> {
	if (!target?.backupDirectory) {
		throw new Error('protected ignored backup is unavailable');
	}
	// 只删除“当前存在但目标不存在”的受保护条目。不能直接删除 protected root，
	// 因为其中可能嵌套明确排除的 node_modules/dist，删除父目录会违背“不回退”承诺。
	const removedEntries = Object.keys(current.entries)
		.filter((relativePath) => !target.entries[relativePath])
		.filter(
			(relativePath) =>
				!current.excludedRoots.some((excluded) => excluded.startsWith(`${relativePath}/`)),
		)
		.sort((left, right) => right.split('/').length - left.split('/').length);
	for (const relativePath of removedEntries) {
		await rm(resolveWorkspacePath(workspaceRoot, relativePath), {
			recursive: true,
			force: true,
		});
	}

	for (const [relativePath, entry] of Object.entries(target.entries)) {
		const destination = resolveWorkspacePath(workspaceRoot, relativePath);
		if (entry.type === 'directory') {
			const currentEntry = current.entries[relativePath];
			if (currentEntry && currentEntry.type !== 'directory') {
				await rm(destination, { recursive: true, force: true });
			}
			await mkdir(destination, { recursive: true });
			await chmod(destination, entry.mode);
			continue;
		}
		await mkdir(path.dirname(destination), { recursive: true });
		if (entry.type === 'symlink') {
			await rm(destination, { recursive: true, force: true });
			await symlink(entry.target, destination);
			continue;
		}
		if (current.entries[relativePath] && current.entries[relativePath]?.type !== 'file') {
			await rm(destination, { recursive: true, force: true });
		}
		await copyFile(resolveBackupPath(target.backupDirectory, relativePath), destination);
		await chmod(destination, entry.mode);
	}
}

/**
 * 断言保护的文件系统快照的恢复是否安全。
 * @param target 目标快照
 * @param current 当前快照
 */
function assertIgnoredRestoreSafe(
	target: IgnoredSnapshot | undefined,
	current: IgnoredSnapshot,
): void {
	if (!target) {
		throw new Error('protected ignored snapshot is unavailable');
	}
	for (const [relativePath, entry] of Object.entries(target.entries)) {
		if (entry.type === 'directory') {
			continue;
		}
		const excludedDescendant = current.excludedRoots.find((excluded) =>
			excluded.startsWith(`${relativePath}/`),
		);
		if (excludedDescendant) {
			throw new Error(
				`cannot restore ${relativePath} without deleting excluded path ${excludedDescendant}`,
			);
		}
	}
}

async function cleanupCheckpoint(checkpoint: WorkspaceCheckpoint): Promise<void> {
	const backupDirectories = [
		checkpoint.ignoredBefore?.backupDirectory,
		checkpoint.filesystemBefore?.backupDirectory,
	].filter((item): item is string => Boolean(item));
	await Promise.all(
		backupDirectories.map((directory) => rm(directory, { recursive: true, force: true })),
	);
}

/**
 * 解析工作目录路径。
 * @param workspaceRoot 工作目录根目录
 * @param relativePath 相对路径
 * @returns 解析后的绝对路径
 */
function resolveWorkspacePath(workspaceRoot: string, relativePath: string): string {
	const candidate = path.resolve(workspaceRoot, relativePath);
	const relative = path.relative(workspaceRoot, candidate);
	if (relative.startsWith('..') || path.isAbsolute(relative)) {
		throw new Error(`ignored path escapes workspace: ${relativePath}`);
	}
	return candidate;
}

/**
 * 解析备份目录路径。
 * @param backupDirectory 备份目录根目录
 * @param relativePath 相对路径
 * @returns 解析后的绝对路径
 */
function resolveBackupPath(backupDirectory: string, relativePath: string): string {
	const candidate = path.resolve(backupDirectory, relativePath);
	const relative = path.relative(backupDirectory, candidate);
	if (relative.startsWith('..') || path.isAbsolute(relative)) {
		throw new Error(`ignored backup path escapes snapshot: ${relativePath}`);
	}
	return candidate;
}

/**
 * 归一化标签。
 * @param label 标签
 * @returns 归一化后的标签
 */
function normalizeLabel(label: string): string {
	const singleLine = label.replace(/\s+/g, ' ').trim();
	return singleLine.length > 72 ? `${singleLine.slice(0, 69)}...` : singleLine;
}

function stableStringify(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(stableStringify).join(',')}]`;
	}
	if (value && typeof value === 'object') {
		const record = value as Record<string, unknown>;
		return `{${Object.keys(record)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
			.join(',')}}`;
	}
	return JSON.stringify(value);
}

/**
 * 去重并排序。
 * @param values 原始值数组
 * @returns 去重并排序后的值
 */
function uniqueSorted(values: string[]): string[] {
	return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}
/**
 * 转换为 POSIX 路径。
 * @param value 原始路径
 * @returns 转换后的 POSIX 路径
 */
function toPosixPath(value: string): string {
	return value.split(path.sep).join('/');
}
/**
 * 断言工作目录不包含子模块。
 * @param workspaceRoot 工作目录根目录
 */
async function assertNoSubmodules(workspaceRoot: string): Promise<void> {
	const output = await runGit(workspaceRoot, ['submodule', 'status', '--recursive']);
	if (output) {
		throw new Error('workspace contains submodules; checkpoint rollback is unavailable');
	}
}
/**
 * 对比两个树的文件名。
 * @param workspaceRoot 工作目录根目录
 * @param workspaceRoot 工作目录根目录
 * @param fromTree 从树
 * @param toTree 到树
 * @returns 不同的文件名数组
 */
async function diffTreeNames(
	workspaceRoot: string,
	fromTree: string,
	toTree: string,
): Promise<string[]> {
	const output = await runGit(workspaceRoot, ['diff', '--name-only', fromTree, toTree]);
	return output ? output.split('\n').filter(Boolean) : [];
}

/**
 * 格式化文件列表。
 * @param files 文件名数组
 * @returns 格式化后的文件列表
 */
function formatFileList(files: string[]): string {
	if (files.length === 0) {
		return 'unknown Git-visible changes';
	}
	const visible = files.slice(0, 8);
	return `${visible.join(', ')}${files.length > visible.length ? ` (+${files.length - visible.length} more)` : ''}`;
}

/**
 * 捕获工作目录的树状结构。
 * @param workspaceRoot 工作目录根目录
 * @returns 树状结构的 SHA-1 哈希值
 */
export async function captureWorktree(workspaceRoot: string): Promise<string> {
	const { indexPath, cleanup } = await createTemporaryIndex();
	try {
		await populateIndexFromWorktree(workspaceRoot, indexPath);
		// 必须 await 完 write-tree 后才能进入 finally。若直接 return Promise，
		// finally 会提前删除 index，Git 随后创建 index.lock 时会报目录不存在。
		return await runGit(workspaceRoot, ['write-tree'], indexPath);
	} finally {
		await cleanup();
	}
}

/**
 * 从工作目录填充索引。
 * @param workspaceRoot 工作目录根目录
 * @param indexPath 索引路径
 */
async function populateIndexFromWorktree(workspaceRoot: string, indexPath: string): Promise<void> {
	try {
		// 先以 HEAD 为骨架，确保 tracked 文件及文件 mode 完整；随后 add -A 用磁盘内容覆盖它。
		await runGit(workspaceRoot, ['read-tree', 'HEAD'], indexPath);
	} catch {
		// 新初始化但尚无首个 commit 的仓库没有 HEAD，空 index 仍可捕获当前文件。
		await runGit(workspaceRoot, ['read-tree', '--empty'], indexPath);
	}
	// `git add` 只作用于 GIT_INDEX_FILE 指向的临时 index：
	// - 会捕获 tracked 文件修改、删除以及非 ignored 的新文件；
	// - 不会改变用户暂存区；
	// - 遵循 .gitignore，因此 ignored 文件不在回退承诺范围内。
	await runGit(workspaceRoot, ['add', '-A', '--', '.'], indexPath);
}
/**
 * 创建临时索引。
 * @returns 包含索引路径和清理函数的对象
 */
async function createTemporaryIndex(): Promise<{
	indexPath: string;
	cleanup: () => Promise<void>;
}> {
	// index 和 index.lock 必须位于同一个持续存在的目录中，因此为每次操作创建独立临时目录。
	const directory = await mkdtemp(path.join(os.tmpdir(), 'codewiz-checkpoint-'));
	return {
		indexPath: path.join(directory, 'index'),
		cleanup: () => rm(directory, { recursive: true, force: true }),
	};
}
/**
 * 运行 Git 命令。
 * @param cwd 工作目录
 * @param args 命令参数
 * @param indexPath 索引路径
 * @returns 命令输出
 */
async function runGit(cwd: string, args: string[], indexPath?: string): Promise<string> {
	// 使用 execFile 而不是 shell 拼接，所有参数按 argv 传递，仓库路径无法注入额外命令。
	const { stdout } = await execFileAsync('git', args, {
		cwd,
		env: {
			...process.env,
			// 禁止只读 Git 操作为性能优化刷新真实 index，进一步保证 checkpoint 不扰动暂存区。
			GIT_OPTIONAL_LOCKS: '0',
			// 一旦设置，read-tree/add/write-tree 全部只接触替代 index。
			...(indexPath ? { GIT_INDEX_FILE: indexPath } : {}),
		},
		maxBuffer: 10 * 1024 * 1024,
	});
	return stdout.trim();
}
