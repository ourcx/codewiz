import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceCheckpointManager } from '../agent/checkpoint/workspaceCheckpoint.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(
		temporaryDirectories
			.splice(0)
			.map((directory) => rm(directory, { recursive: true, force: true })),
	);
});

describe('WorkspaceCheckpointManager', { timeout: 15_000 }, () => {
	it('restores the worktree without changing the real Git index', async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), 'codewiz-checkpoint-test-'));
		temporaryDirectories.push(root);
		runGit(root, ['init']);
		runGit(root, ['config', 'user.email', 'codewiz@example.com']);
		runGit(root, ['config', 'user.name', 'CodeWiz Test']);

		const trackedFile = path.join(root, 'tracked.txt');
		const addedFile = path.join(root, 'generated.txt');
		await writeFile(trackedFile, 'committed\n');
		runGit(root, ['add', 'tracked.txt']);
		runGit(root, ['commit', '-m', 'initial']);

		await writeFile(trackedFile, 'staged before turn\n');
		runGit(root, ['add', 'tracked.txt']);
		const stagedBlobBefore = runGit(root, ['rev-parse', ':tracked.txt']);
		await writeFile(trackedFile, 'worktree before turn\n');

		const manager = new WorkspaceCheckpointManager();
		const checkpoint = await manager.begin(root, 'turn-1');
		expect(checkpoint.status, checkpoint.reason).toBe('capturing');

		await writeFile(trackedFile, 'agent changed\n');
		await writeFile(addedFile, 'agent generated\n');
		const completed = await manager.complete('turn-1');
		expect(completed?.status).toBe('ready');
		expect(completed?.changed).toBe(true);

		await manager.rollback('turn-1');

		expect(await readFile(trackedFile, 'utf8')).toBe('worktree before turn\n');
		await expect(readFile(addedFile, 'utf8')).rejects.toThrow();
		expect(runGit(root, ['rev-parse', ':tracked.txt'])).toBe(stagedBlobBefore);
	});

	it('refuses rollback when files changed after the agent turn completed', async () => {
		const root = await createRepository();
		const trackedFile = path.join(root, 'tracked.txt');
		await writeFile(trackedFile, 'before turn\n');

		const manager = new WorkspaceCheckpointManager();
		await manager.begin(root, 'turn-1');
		await writeFile(trackedFile, 'agent changed\n');
		await manager.complete('turn-1');

		await writeFile(trackedFile, 'external changed\n');
		const preview = await manager.previewRollback('turn-1');
		expect(preview.safe).toBe(false);
		expect(preview.conflictingFiles).toEqual(['tracked.txt']);
		await expect(manager.rollback('turn-1')).rejects.toThrow(
			'workspace changed after the latest checkpoint; rollback refused',
		);
		expect(await readFile(trackedFile, 'utf8')).toBe('external changed\n');
	});

	it('restores protected ignored files and leaves disposable build output alone', async () => {
		const root = await createRepository();
		await writeFile(path.join(root, '.gitignore'), 'secrets/\n*.local\ndist/\n');
		runGit(root, ['add', '.gitignore']);
		runGit(root, ['commit', '-m', 'add ignore rules']);
		await mkdir(path.join(root, 'secrets'), { recursive: true });
		await mkdir(path.join(root, 'secrets', 'node_modules'), { recursive: true });
		await mkdir(path.join(root, 'dist'), { recursive: true });
		await writeFile(path.join(root, 'secrets', 'token.local'), 'before\n');
		await writeFile(path.join(root, 'secrets', 'node_modules', 'cache.bin'), 'old cache\n');
		await writeFile(path.join(root, 'dist', 'bundle.js'), 'old build\n');

		const manager = new WorkspaceCheckpointManager();
		const checkpoint = await manager.begin(root, 'turn-ignored', 'update local config');
		expect(checkpoint.protectedEntries).toBeGreaterThan(0);
		expect(checkpoint.excludedRoots).toEqual(['dist', 'secrets/node_modules']);

		await writeFile(path.join(root, 'secrets', 'token.local'), 'agent changed\n');
		await writeFile(path.join(root, 'secrets', 'generated.local'), 'agent generated\n');
		await writeFile(path.join(root, 'secrets', 'node_modules', 'cache.bin'), 'new cache\n');
		await writeFile(path.join(root, 'dist', 'bundle.js'), 'new build\n');
		await manager.complete('turn-ignored');

		const preview = await manager.previewRollback('turn-ignored');
		expect(preview.safe).toBe(true);
		expect(preview.affectedFiles).toContain('secrets/token.local');
		expect(preview.affectedFiles).toContain('secrets/generated.local');
		expect(preview.excludedIgnoredRoots).toEqual(['dist', 'secrets/node_modules']);

		await manager.rollback('turn-ignored');
		expect(await readFile(path.join(root, 'secrets', 'token.local'), 'utf8')).toBe('before\n');
		await expect(readFile(path.join(root, 'secrets', 'generated.local'), 'utf8')).rejects.toThrow();
		expect(await readFile(path.join(root, 'secrets', 'node_modules', 'cache.bin'), 'utf8')).toBe(
			'new cache\n',
		);
		expect(await readFile(path.join(root, 'dist', 'bundle.js'), 'utf8')).toBe('new build\n');
	});

	it('can roll back across multiple completed turns when no external changes exist', async () => {
		const root = await createRepository();
		const trackedFile = path.join(root, 'tracked.txt');
		const manager = new WorkspaceCheckpointManager();

		await manager.begin(root, 'turn-1', 'first change');
		await writeFile(trackedFile, 'turn one\n');
		await manager.complete('turn-1');
		await manager.begin(root, 'turn-2', 'second change');
		await writeFile(trackedFile, 'turn two\n');
		await manager.complete('turn-2');

		const preview = await manager.previewRollback('turn-1');
		expect(preview.safe).toBe(true);
		expect(preview.affectedFiles).toEqual(['tracked.txt']);
		await manager.rollback('turn-1');

		expect(await readFile(trackedFile, 'utf8')).toBe('committed\n');
		expect(manager.list()).toEqual([]);
	});

	it('uses a filesystem snapshot for a non-Git workspace', async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), 'codewiz-non-git-test-'));
		temporaryDirectories.push(root);
		await mkdir(path.join(root, 'src'), { recursive: true });
		await mkdir(path.join(root, 'node_modules', 'package'), { recursive: true });
		await writeFile(path.join(root, 'src', 'main.txt'), 'before\n');
		await writeFile(path.join(root, 'node_modules', 'package', 'cache.txt'), 'old cache\n');

		const manager = new WorkspaceCheckpointManager();
		const checkpoint = await manager.begin(root, 'turn-non-git', 'edit plain folder');
		expect(checkpoint.status, checkpoint.reason).toBe('capturing');
		expect(checkpoint.backend).toBe('filesystem');
		expect(checkpoint.excludedRoots).toEqual(['node_modules']);

		await writeFile(path.join(root, 'src', 'main.txt'), 'agent changed\n');
		await writeFile(path.join(root, 'src', 'generated.txt'), 'generated\n');
		await writeFile(path.join(root, 'node_modules', 'package', 'cache.txt'), 'new cache\n');
		await manager.complete('turn-non-git');
		await manager.rollback('turn-non-git');

		expect(await readFile(path.join(root, 'src', 'main.txt'), 'utf8')).toBe('before\n');
		await expect(readFile(path.join(root, 'src', 'generated.txt'), 'utf8')).rejects.toThrow();
		expect(await readFile(path.join(root, 'node_modules', 'package', 'cache.txt'), 'utf8')).toBe(
			'new cache\n',
		);
	});

	it('uses a filesystem snapshot when the workspace is a Git repository subdirectory', async () => {
		const repositoryRoot = await createRepository();
		const workspaceRoot = path.join(repositoryRoot, 'packages', 'app');
		await mkdir(workspaceRoot, { recursive: true });
		await writeFile(path.join(workspaceRoot, 'app.txt'), 'before\n');

		const manager = new WorkspaceCheckpointManager();
		const checkpoint = await manager.begin(workspaceRoot, 'turn-subdirectory', 'edit package');
		expect(checkpoint.status, checkpoint.reason).toBe('capturing');
		expect(checkpoint.backend).toBe('filesystem');

		await writeFile(path.join(workspaceRoot, 'app.txt'), 'agent changed\n');
		await manager.complete('turn-subdirectory');
		await manager.rollback('turn-subdirectory');

		expect(await readFile(path.join(workspaceRoot, 'app.txt'), 'utf8')).toBe('before\n');
	});

	it('does not offer rollback for repositories with submodules', async () => {
		const root = await createRepository();
		const gitModules = path.join(root, '.gitmodules');
		await writeFile(
			gitModules,
			'[submodule "nested"]\n\tpath = nested\n\turl = https://example.invalid/nested.git\n',
		);
		runGit(root, ['add', '.gitmodules']);
		runGit(root, ['commit', '-m', 'add submodule metadata']);
		runGit(root, [
			'update-index',
			'--add',
			'--cacheinfo',
			'160000,0123456789012345678901234567890123456789,nested',
		]);

		const checkpoint = await new WorkspaceCheckpointManager().begin(root, 'turn-submodule');
		expect(checkpoint.status).toBe('unavailable');
		expect(checkpoint.reason).toContain('submodules');
	});
});

async function createRepository(): Promise<string> {
	const root = await mkdtemp(path.join(os.tmpdir(), 'codewiz-checkpoint-test-'));
	temporaryDirectories.push(root);
	runGit(root, ['init']);
	runGit(root, ['config', 'user.email', 'codewiz@example.com']);
	runGit(root, ['config', 'user.name', 'CodeWiz Test']);
	const trackedFile = path.join(root, 'tracked.txt');
	await writeFile(trackedFile, 'committed\n');
	runGit(root, ['add', 'tracked.txt']);
	runGit(root, ['commit', '-m', 'initial']);
	return root;
}

function runGit(cwd: string, args: string[]): string {
	return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}
