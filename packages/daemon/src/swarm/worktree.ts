import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { SwarmWorktreeRef } from '@codewiz/shared';

const execFileAsync = promisify(execFile);

async function git(args: string[], cwd: string): Promise<string> {
	const { stdout } = await execFileAsync('git', args, {
		cwd,
		maxBuffer: 16 * 1024 * 1024,
	});
	return stdout;
}

export async function createSwarmWorktree(
	mainWorkspaceRoot: string,
	memberName: string,
	mode: 'share' | 'branch',
): Promise<SwarmWorktreeRef> {
	const resolved = await fs.realpath(path.resolve(mainWorkspaceRoot));
	const repoRoot = await fs.realpath(
		(await git(['rev-parse', '--show-toplevel'], resolved)).trim(),
	);
	const baseCommit = (await git(['rev-parse', 'HEAD'], repoRoot)).trim();
	const repoHash = crypto.createHash('sha256').update(repoRoot).digest('hex').slice(0, 10);
	const safeName = memberName.replace(/[^a-zA-Z0-9_-]/g, '_');
	const baseDir = path.join(await fs.realpath(tmpdir()), 'codewiz-swarm-worktrees', repoHash);
	await fs.mkdir(baseDir, { recursive: true });

	const worktreePath = path.join(baseDir, `${mode}-${safeName}`);
	const branch = `codewiz/swarm-${safeName}-${crypto.randomUUID().slice(0, 6)}`;

	await git(['worktree', 'remove', '--force', worktreePath], repoRoot).catch(() => undefined);
	await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);

	await git(['worktree', 'add', '-b', branch, worktreePath, baseCommit], repoRoot);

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

export async function mergeSwarmWorktree(worktree: SwarmWorktreeRef): Promise<{
	ok: boolean;
	filesChanged: string[];
	error?: string;
}> {
	const wtRoot = (await git(['rev-parse', '--show-toplevel'], worktree.path)).trim();
	const mainRoot = worktree.mainWorkspaceRoot;
	const base = worktree.baseCommit ?? 'HEAD';

	await git(['add', '-A'], wtRoot);
	const statusOut = (await git(['status', '--porcelain'], wtRoot)).trim();
	if (statusOut) {
		await git(
			[
				'-c',
				'user.name=CodeWiz Swarm',
				'-c',
				'user.email=swarm@codewiz.local',
				'commit',
				'-m',
				`codewiz swarm: ${worktree.branch}`,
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
	const patchFile = path.join(
		tmpdir(),
		`codewiz-swarm-patch-${crypto.randomUUID().slice(0, 8)}.patch`,
	);
	await fs.writeFile(patchFile, patch, 'utf8');
	try {
		await git(['apply', '--3way', '--check', patchFile], mainRoot);
		await git(['apply', '--3way', patchFile], mainRoot);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			filesChanged,
			error: `合并到主工作区发生冲突，隔离分支 ${worktree.branch} 已保留：${message}`,
		};
	} finally {
		await fs.rm(patchFile, { force: true }).catch(() => undefined);
	}

	await removeWorktreeInternal(mainRoot, wtRoot, worktree.branch);
	return { ok: true, filesChanged };
}

export async function discardSwarmWorktree(worktree: SwarmWorktreeRef): Promise<void> {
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
