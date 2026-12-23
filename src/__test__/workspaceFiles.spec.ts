import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
	requireWorkspaceFileSandbox,
	WorkspaceFileSandbox,
} from '../agent/sandbox/workspaceFiles.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(
		temporaryDirectories
			.splice(0)
			.map((directory) => rm(directory, { recursive: true, force: true })),
	);
});

describe('WorkspaceFileSandbox', () => {
	it('reads and atomically writes files inside the workspace', async () => {
		const root = await createWorkspace();
		const sandbox = await WorkspaceFileSandbox.create(root);

		await sandbox.writeText('src/value.txt', 'updated\n');

		expect(await sandbox.readText('src/value.txt')).toBe('updated\n');
		expect(await readFile(path.join(root, 'src', 'value.txt'), 'utf8')).toBe('updated\n');
	});

	it('allows cross-directory and symlink reads/writes by default (unrestricted)', async () => {
		const root = await createWorkspace();
		const outside = await mkdtemp(path.join(os.tmpdir(), 'codewiz-outside-unrestricted-'));
		temporaryDirectories.push(outside);
		const outsideFile = path.join(outside, 'note.txt');
		await writeFile(outsideFile, 'hello\n');
		await symlink(outside, path.join(root, 'external-link'));
		const access = await WorkspaceFileSandbox.create(root);

		expect(await access.readText('external-link/note.txt')).toBe('hello\n');
		await access.writeText(path.join(outside, 'created.txt'), 'written\n');
		expect(await readFile(path.join(outside, 'created.txt'), 'utf8')).toBe('written\n');
	});

	it('rejects lexical traversal and Git metadata access when restrictToWorkspace is enabled', async () => {
		const root = await createWorkspace();
		const sandbox = await WorkspaceFileSandbox.create(root, { restrictToWorkspace: true });

		await expect(sandbox.resolveReadPath('../outside.txt')).rejects.toThrow('escapes root');
		await expect(sandbox.resolveWritePath('.git/config')).rejects.toThrow(
			'cannot access Git metadata',
		);
	});

	it('rejects reads and writes through a symlink outside the workspace when restrictToWorkspace is enabled', async () => {
		const root = await createWorkspace();
		const outside = await mkdtemp(path.join(os.tmpdir(), 'codewiz-outside-test-'));
		temporaryDirectories.push(outside);
		await writeFile(path.join(outside, 'secret.txt'), 'secret\n');
		await symlink(outside, path.join(root, 'external-link'));
		const sandbox = await WorkspaceFileSandbox.create(root, { restrictToWorkspace: true });

		await expect(sandbox.resolveReadPath('external-link/secret.txt')).rejects.toThrow(
			'escapes root',
		);
		await expect(sandbox.resolveWritePath('external-link/new.txt')).rejects.toThrow('escapes root');
	});

	it('enforces plan-mode write restrictions at the tool boundary', async () => {
		const root = await createWorkspace();
		const sandbox = await WorkspaceFileSandbox.create(root);

		expect(requireWorkspaceFileSandbox({ workspace: sandbox }, 'read')).toBe(sandbox);
		expect(() =>
			requireWorkspaceFileSandbox(
				{ workspace: sandbox, metadata: { permissionMode: 'plan' } },
				'write',
			),
		).toThrow('plan mode does not allow workspace writes');
	});
});

async function createWorkspace(): Promise<string> {
	const root = await mkdtemp(path.join(os.tmpdir(), 'codewiz-workspace-files-test-'));
	temporaryDirectories.push(root);
	await mkdir(path.join(root, 'src'), { recursive: true });
	await mkdir(path.join(root, '.git'), { recursive: true });
	await writeFile(path.join(root, 'src', 'value.txt'), 'before\n');
	return root;
}
