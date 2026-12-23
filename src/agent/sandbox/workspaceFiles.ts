import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

const DEFAULT_MAX_READ_BYTES = 2 * 1024 * 1024;

export interface WorkspaceFileAccessOptions {
	/** 默认 false（去沙箱）：放开跨工作区与符号链接读写；显式传 true 时恢复严格工作区边界校验。 */
	restrictToWorkspace?: boolean;
	/** 仅在 restrictToWorkspace=true 时生效，默认 false 禁止读写 .git 元数据。 */
	allowGitMetadata?: boolean;
}

/**
 * 工作区文件访问器（原 WorkspaceFileSandbox）。
 * 默认关闭路径越界与符号链接拦截，保留原子 temp+rename 写入、大文件读取上限和 plan 模式只读护栏。
 */
export class WorkspaceFileSandbox {
	private readonly restrictToWorkspace: boolean;
	private readonly allowGitMetadata: boolean;

	private constructor(
		readonly root: string,
		options: WorkspaceFileAccessOptions = {},
	) {
		this.restrictToWorkspace = options.restrictToWorkspace ?? false;
		this.allowGitMetadata = options.allowGitMetadata ?? !this.restrictToWorkspace;
	}

	static async create(
		workspaceRoot: string,
		options?: WorkspaceFileAccessOptions,
	): Promise<WorkspaceFileSandbox> {
		const root = await realpath(path.resolve(workspaceRoot));
		const rootStat = await stat(root);
		if (!rootStat.isDirectory()) {
			throw new Error('workspace root is not a directory');
		}
		return new WorkspaceFileSandbox(root, options);
	}

	/**
	 * 解析必须已存在的读取路径。
	 * restrictToWorkspace=false 时允许读取任意可访问路径与符号链接；
	 * restrictToWorkspace=true 时展开符号链接并校验仍在工作区内。
	 */
	async resolveReadPath(requestedPath: string): Promise<string> {
		const lexicalPath = this.resolveLexicalPath(requestedPath);
		const resolvedPath = await realpath(lexicalPath);
		if (this.restrictToWorkspace) {
			this.assertInsideWorkspace(resolvedPath, requestedPath);
		}
		if (!this.allowGitMetadata) {
			this.assertOutsideGitMetadata(resolvedPath, requestedPath);
		}
		return resolvedPath;
	}

	/**
	 * 解析写入路径。
	 * restrictToWorkspace=false 时不拦截工作区外路径或符号链接；
	 * restrictToWorkspace=true 时校验父目录 realpath、禁止通过符号链接写入及保护 .git。
	 */
	async resolveWritePath(requestedPath: string): Promise<string> {
		const lexicalPath = this.resolveLexicalPath(requestedPath);
		if (!this.restrictToWorkspace) {
			if (!this.allowGitMetadata) {
				this.assertOutsideGitMetadata(lexicalPath, requestedPath);
			}
			return lexicalPath;
		}
		if (!this.allowGitMetadata) {
			this.assertOutsideGitMetadata(lexicalPath, requestedPath);
		}
		try {
			const targetStat = await lstat(lexicalPath);
			if (targetStat.isSymbolicLink()) {
				throw new Error(`refusing to write through symbolic link: ${requestedPath}`);
			}
		} catch (error) {
			if (!isMissingPathError(error)) {
				throw error;
			}
		}

		const { ancestor, remainder } = await findExistingAncestor(lexicalPath);
		const realAncestor = await realpath(ancestor);
		this.assertInsideWorkspace(realAncestor, requestedPath);
		if (!this.allowGitMetadata) {
			this.assertOutsideGitMetadata(realAncestor, requestedPath);
		}
		const resolvedPath = path.resolve(realAncestor, ...remainder);
		this.assertInsideWorkspace(resolvedPath, requestedPath);
		if (!this.allowGitMetadata) {
			this.assertOutsideGitMetadata(resolvedPath, requestedPath);
		}
		return resolvedPath;
	}

	async readText(requestedPath: string, maxBytes = DEFAULT_MAX_READ_BYTES): Promise<string> {
		const resolvedPath = await this.resolveReadPath(requestedPath);
		const fileStat = await stat(resolvedPath);
		if (!fileStat.isFile()) {
			throw new Error(`workspace read target is not a file: ${requestedPath}`);
		}
		if (fileStat.size > maxBytes) {
			throw new Error(`workspace read exceeds ${maxBytes} bytes: ${requestedPath}`);
		}
		return readFile(resolvedPath, 'utf8');
	}

	/**
	 * 在目标同目录先写临时文件，再 rename 覆盖，避免进程中止时留下半截内容。
	 * 临时文件仍位于工作区内，因此会被当前轮 checkpoint 捕获。
	 */
	async writeText(requestedPath: string, content: string): Promise<void> {
		const resolvedPath = await this.resolveWritePath(requestedPath);
		await mkdir(path.dirname(resolvedPath), { recursive: true });
		const temporaryPath = path.join(
			path.dirname(resolvedPath),
			`.codewiz-write-${randomUUID()}.tmp`,
		);
		try {
			await writeFile(temporaryPath, content, { encoding: 'utf8', mode: 0o600 });
			await rename(temporaryPath, resolvedPath);
		} finally {
			await rm(temporaryPath, { force: true });
		}
	}

	/**
	 * 解析路径为绝对路径，确保其位于工作区内。
	 * @param requestedPath 工具请求的路径
	 * @returns 绝对路径
	 */
	private resolveLexicalPath(requestedPath: string): string {
		const value = requestedPath.trim();
		if (!value) {
			throw new Error('workspace path is empty');
		}
		const candidate = path.isAbsolute(value) ? path.resolve(value) : path.resolve(this.root, value);
		if (this.restrictToWorkspace) {
			this.assertInsideWorkspace(candidate, requestedPath);
		}
		return candidate;
	}

	/**
	 * 确保路径位于工作区内。
	 * @param candidate 绝对路径
	 * @param originalPath 原始路径
	 */
	private assertInsideWorkspace(candidate: string, originalPath: string): void {
		const relative = path.relative(this.root, candidate);
		if (relative.startsWith('..') || path.isAbsolute(relative)) {
			throw new Error(`workspace path escapes root: ${originalPath}`);
		}
	}

	/**
	 * 确保路径不位于 Git 元数据目录。
	 * @param candidate 绝对路径
	 * @param originalPath 原始路径
	 */
	private assertOutsideGitMetadata(candidate: string, originalPath: string): void {
		const relative = path.relative(this.root, candidate);
		if (relative === '.git' || relative.startsWith(`.git${path.sep}`)) {
			throw new Error(`workspace tools cannot access Git metadata: ${originalPath}`);
		}
	}
}

export const WorkspaceFileAccess = WorkspaceFileSandbox;
export type WorkspaceFileAccess = WorkspaceFileSandbox;

/**
 * Tool handler 的统一入口检查。write 工具在 plan 模式下必须失败，不能只依赖
 * Prompt 要求模型“不要写”，因为真正的权限边界必须由宿主代码执行。
 */
export function requireWorkspaceFileSandbox(
	context: {
		workspace?: WorkspaceFileSandbox;
		metadata?: Record<string, unknown>;
	},
	access: 'read' | 'write',
): WorkspaceFileSandbox {
	if (!context.workspace) {
		throw new Error('workspace file sandbox is unavailable');
	}
	if (access === 'write' && context.metadata?.permissionMode === 'plan') {
		throw new Error('plan mode does not allow workspace writes');
	}
	return context.workspace;
}

/**
 * 查找目标路径的最近存在的祖先目录。
 * @param targetPath 目标路径
 * @returns 最近存在的祖先目录和剩余路径
 */
async function findExistingAncestor(
	targetPath: string,
): Promise<{ ancestor: string; remainder: string[] }> {
	let current = targetPath;
	const remainder: string[] = [];
	while (true) {
		try {
			await lstat(current);
			return { ancestor: current, remainder };
		} catch (error) {
			if (!isMissingPathError(error)) {
				throw error;
			}
			const parent = path.dirname(current);
			if (parent === current) {
				throw new Error(`no existing ancestor for workspace path: ${targetPath}`);
			}
			remainder.unshift(path.basename(current));
			current = parent;
		}
	}
}

/**
 * 判断是否为ENOENT错误，即路径不存在。
 * @param error 错误对象
 * @returns 是否为ENOENT错误
 */
function isMissingPathError(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		'code' in error &&
		(error as { code?: unknown }).code === 'ENOENT'
	);
}
