import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

import { buildSandboxedLaunch, buildSeatbeltProfile } from '../agent/terminal/sandbox.js';
import { DEFAULT_TERMINAL_SETTINGS } from '../integrations/llm/settings.js';

const execFileAsync = promisify(execFile);

describe('terminal sandbox', () => {
	it('disables OS sandbox by default in DEFAULT_TERMINAL_SETTINGS', () => {
		expect(DEFAULT_TERMINAL_SETTINGS.sandboxEnabled).toBe(false);
		expect(DEFAULT_TERMINAL_SETTINGS.permissionMode).toBe('full-access');
		expect(DEFAULT_TERMINAL_SETTINGS.sandboxNetworkAccess).toBe('allow');
	});

	it('builds a Seatbelt profile with workspace-only writes and denied network', () => {
		const profile = buildSeatbeltProfile('/workspace/project', '/private/tmp', 'deny');

		expect(profile).toContain('(deny file-write*');
		expect(profile).toContain('(subpath "/workspace/project")');
		expect(profile).toContain('(subpath "/workspace/project/.git")');
		expect(profile).toContain('(deny network*)');
	});

	it('does not wrap the shell when the sandbox is explicitly disabled', () => {
		expect(
			buildSandboxedLaunch(
				'/bin/sh',
				['-lc', 'pwd'],
				{
					enabled: false,
					workspaceRoot: '/workspace/project',
					networkAccess: 'deny',
				},
				'win32',
			),
		).toEqual({
			executable: '/bin/sh',
			args: ['-lc', 'pwd'],
			backend: 'none',
		});
	});

	it('degrades with an explicit warning on Windows instead of failing all commands', () => {
		expect(
			buildSandboxedLaunch(
				'cmd.exe',
				['/c', 'echo ready'],
				{
					enabled: true,
					workspaceRoot: 'C:\\workspace\\project',
					networkAccess: 'deny',
				},
				'win32',
			),
		).toMatchObject({
			executable: 'cmd.exe',
			args: ['/c', 'echo ready'],
			backend: 'none',
			warning: expect.stringContaining('Windows'),
		});
	});

	it.runIf(process.platform === 'darwin')(
		'allows workspace writes but blocks sibling and .git writes on macOS',
		async () => {
			const root = await mkdtemp(path.join(os.tmpdir(), 'codewiz-sandbox-test-'));
			const workspace = path.join(root, 'workspace');
			const temporaryDirectory = path.join(workspace, '.tmp');
			await mkdir(path.join(workspace, '.git'), { recursive: true });
			await mkdir(temporaryDirectory);
			const profile = buildSeatbeltProfile(workspace, temporaryDirectory, 'allow');
			try {
				await execFileAsync('/usr/bin/sandbox-exec', [
					'-p',
					profile,
					'/usr/bin/touch',
					path.join(workspace, 'allowed.txt'),
				]);
				await access(path.join(workspace, 'allowed.txt'));

				await expect(
					execFileAsync('/usr/bin/sandbox-exec', [
						'-p',
						profile,
						'/usr/bin/touch',
						path.join(root, 'blocked.txt'),
					]),
				).rejects.toThrow();
				await expect(
					execFileAsync('/usr/bin/sandbox-exec', [
						'-p',
						profile,
						'/usr/bin/touch',
						path.join(workspace, '.git', 'blocked.txt'),
					]),
				).rejects.toThrow();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);
});
