import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { TaskWorktreeInfo } from './types.js';

const execFileAsync = promisify(execFile);

async function git(args: string[], cwd: string): Promise<string> {
	const { stdout } = await execFileAsync('git', args, {
		cwd,
		maxBuffer: 16 * 1024 * 1024,
	});
	return stdout;
}

export async function createTaskWorktree(
	mainWorkspaceRoot: string,
	taskId: string,
): Promise<TaskWorktreeInfo> {
	const resolved = await fs.realpath(path.resolve(mainWorkspaceRoot));
	const repoRoot = await fs.realpath(
		(await git(['rev-parse', '--show-toplevel'], resolved)).trim(),
	);
	const baseCommit = (await git(['rev-parse', 'HEAD'], repoRoot)).trim();
	const repoHash = crypto.createHash('sha256').update(repoRoot).digest('hex').slice(0, 10);
	const baseDir = path.join(await fs.realpath(tmpdir()), 'codewiz-worktrees', repoHash);
	await fs.mkdir(baseDir, { recursive: true });
	const worktreePath = path.join(baseDir, taskId);
	const branch = `codewiz/${taskId}`;

	// 若残留同名目录/分支，先清理避免冲突。
	await git(['worktree', 'remove', '--force', worktreePath], repoRoot).catch(() => undefined);
	await git(['branch', '-D', branch], repoRoot).catch(() => undefined);
	await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);

	await git(['worktree', 'add', '-b', branch, worktreePath, baseCommit], repoRoot);

	// 若用户打开的是仓库子目录，执行路径保持相同相对子路径。
	const relSubdir = path.relative(repoRoot, resolved);
	const executionPath = relSubdir ? path.join(worktreePath, relSubdir) : worktreePath;

	return {
		mainWorkspaceRoot: repoRoot,
		path: executionPath,
		branch,
		baseCommit,
		status: 'active',
	};
}

export async function mergeTaskWorktree(worktree: TaskWorktreeInfo): Promise<{
	ok: boolean;
	filesChanged: string[];
	error?: string;
}> {
	const wtRoot = (await git(['rev-parse', '--show-toplevel'], worktree.path)).trim();
	const mainRoot = worktree.mainWorkspaceRoot;
	const base = worktree.baseCommit ?? 'HEAD';

	// 把隔离 worktree 中的新增/修改统一暂存，以便生成包含新文件的完整补丁。
	await git(['add', '-A'], wtRoot);
	const statusOut = (await git(['status', '--porcelain'], wtRoot)).trim();
	if (statusOut) {
		await git(
			[
				'-c',
				'user.name=CodeWiz',
				'-c',
				'user.email=codewiz@local',
				'commit',
				'-m',
				`codewiz: ${worktree.branch}`,
				'--no-verify',
			],
			wtRoot,
		);
	}

	const namesOut = (await git(['diff', '--name-only', `${base}..HEAD`], wtRoot)).trim();
	const filesChanged = namesOut ? namesOut.split(/\r?\n/).filter(Boolean) : [];
	if (filesChanged.length === 0) {
		await removeWorktreeInternal(mainRoot, wtRoot, worktree.branch);
		return { ok: true, filesChanged: [] };
	}

	const patch = await git(['diff', '--binary', `${base}..HEAD`], wtRoot);
	const patchFile = path.join(tmpdir(), `codewiz-patch-${crypto.randomUUID().slice(0, 8)}.patch`);
	await fs.writeFile(patchFile, patch, 'utf8');
	try {
		await git(['apply', '--3way', '--check', patchFile], mainRoot);
		await git(['apply', '--3way', patchFile], mainRoot);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			filesChanged,
			error: `合并到主工作区发生冲突，隔离分支 ${worktree.branch} 已保留供手动处理：${message}`,
		};
	} finally {
		await fs.rm(patchFile, { force: true }).catch(() => undefined);
	}

	await removeWorktreeInternal(mainRoot, wtRoot, worktree.branch);
	return { ok: true, filesChanged };
}

export async function discardTaskWorktree(worktree: TaskWorktreeInfo): Promise<void> {
	const wtRoot = await git(['rev-parse', '--show-toplevel'], worktree.path)
		.then((out) => out.trim())
		.catch(() => worktree.path);
	await removeWorktreeInternal(worktree.mainWorkspaceRoot, wtRoot, worktree.branch);
}

async function removeWorktreeInternal(
	mainRoot: string,
	worktreeRoot: string,
	branch: string,
): Promise<void> {
	await git(['worktree', 'remove', '--force', worktreeRoot], mainRoot).catch(() => undefined);
	await fs.rm(worktreeRoot, { recursive: true, force: true }).catch(() => undefined);
	await git(['worktree', 'prune'], mainRoot).catch(() => undefined);
	await git(['branch', '-D', branch], mainRoot).catch(() => undefined);
}
