import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

const DEFAULT_MAX_READ_BYTES = 2 * 1024 * 1024;

/**
 * Extension Host 内读写工具的工作区文件 broker。
 *
 * 终端命令可以交给 Seatbelt/Bubblewrap 约束整个子进程，但普通 Tool handler
 * 直接运行在 Extension Host 中，操作系统沙箱无法只限制其中一个函数。因此所有
 * read/write 工具必须通过本类访问文件，不能直接调用 node:fs。
 */
export class WorkspaceFileSandbox {
	private constructor(readonly root: string) {}

	static async create(workspaceRoot: string): Promise<WorkspaceFileSandbox> {
		const root = await realpath(path.resolve(workspaceRoot));
		const rootStat = await stat(root);
		if (!rootStat.isDirectory()) {
			throw new Error('workspace root is not a directory');
		}
		return new WorkspaceFileSandbox(root);
	}

	/**
	 * 解析必须已存在的读取路径。realpath 会展开路径中的所有符号链接，展开后的
	 * 真实目标仍必须位于 workspaceRoot 内，防止 `workspace/link -> ~/secret`。
	 */
	async resolveReadPath(requestedPath: string): Promise<string> {
		const lexicalPath = this.resolveLexicalPath(requestedPath);
		const resolvedPath = await realpath(lexicalPath);
		this.assertInsideWorkspace(resolvedPath, requestedPath);
		this.assertOutsideGitMetadata(resolvedPath, requestedPath);
		return resolvedPath;
	}

	/**
	 * 解析写入路径。目标可以尚不存在，但最近的已存在父目录会先 realpath，
	 * 从而拦截父目录符号链接逃逸。已存在的目标若自身是符号链接则直接拒绝，
	 * 避免写工具跟随链接覆盖另一个文件。
	 */
	async resolveWritePath(requestedPath: string): Promise<string> {
		const lexicalPath = this.resolveLexicalPath(requestedPath);
		this.assertOutsideGitMetadata(lexicalPath, requestedPath);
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
		this.assertOutsideGitMetadata(realAncestor, requestedPath);
		const resolvedPath = path.resolve(realAncestor, ...remainder);
		this.assertInsideWorkspace(resolvedPath, requestedPath);
		this.assertOutsideGitMetadata(resolvedPath, requestedPath);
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
		this.assertInsideWorkspace(candidate, requestedPath);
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
