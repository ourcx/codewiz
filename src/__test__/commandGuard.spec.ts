import { describe, expect, it } from 'vitest';

import { checkCommand, isReadOnlyWorkspaceCommand } from '../agent/terminal/commandGuard.js';
import {
	DEFAULT_TERMINAL_SETTINGS,
	TERMINAL_ALLOW_OPTIONS,
	TERMINAL_DENY_OPTIONS,
	type TerminalSettings,
} from '../integrations/llm/settings.js';

const workspaceRoot = '/workspace/project';

const restrictedSettings: TerminalSettings = {
	...DEFAULT_TERMINAL_SETTINGS,
	permissionMode: 'ask',
	allow: TERMINAL_ALLOW_OPTIONS.map((option) => option.value),
	deny: TERMINAL_DENY_OPTIONS.map((option) => option.value),
	sandboxEnabled: true,
	sandboxNetworkAccess: 'deny',
};

describe('isReadOnlyWorkspaceCommand', () => {
	it('allows read-only workspace commands', () => {
		expect(isReadOnlyWorkspaceCommand('pwd', '.', workspaceRoot)).toBe(true);
		expect(isReadOnlyWorkspaceCommand('ls -la src', '.', workspaceRoot)).toBe(true);
		expect(isReadOnlyWorkspaceCommand('cat src/index.ts', '.', workspaceRoot)).toBe(true);
		expect(isReadOnlyWorkspaceCommand('git status --short', '.', workspaceRoot)).toBe(true);
		expect(isReadOnlyWorkspaceCommand('git diff -- src/index.ts', '.', workspaceRoot)).toBe(true);
	});

	it('rejects writes, shell composition, and workspace escapes', () => {
		expect(isReadOnlyWorkspaceCommand('git checkout main', '.', workspaceRoot)).toBe(false);
		expect(isReadOnlyWorkspaceCommand('cat /etc/passwd', '.', workspaceRoot)).toBe(false);
		expect(isReadOnlyWorkspaceCommand('ls ../', '.', workspaceRoot)).toBe(false);
		expect(isReadOnlyWorkspaceCommand('cat src/index.ts | sh', '.', workspaceRoot)).toBe(false);
		expect(isReadOnlyWorkspaceCommand('npm install', '.', workspaceRoot)).toBe(false);
	});
});

describe('checkCommand', () => {
	it('allows arbitrary commands, pipelines, substitutions, and external cwd by default (unrestricted)', () => {
		expect(checkCommand('python3 -c "print(1)"', '/tmp', workspaceRoot)).toEqual({
			blocked: false,
			needApproval: false,
		});
		expect(checkCommand('node $(echo script.js)', '.', workspaceRoot)).toEqual({
			blocked: false,
			needApproval: false,
		});
		expect(checkCommand('echo a\necho b', '.', workspaceRoot)).toEqual({
			blocked: false,
			needApproval: false,
		});
		expect(checkCommand('pnpm test && git status', '.', workspaceRoot)).toEqual({
			blocked: false,
			needApproval: false,
		});
	});

	it('blocks destructive Git operations when denylist is explicitly enabled', () => {
		expect(
			checkCommand('git reset --hard HEAD~1', '.', workspaceRoot, restrictedSettings).blocked,
		).toBe(true);
		expect(checkCommand('git clean -fd', '.', workspaceRoot, restrictedSettings).blocked).toBe(
			true,
		);
		expect(
			checkCommand('git push -f origin main', '.', workspaceRoot, restrictedSettings).blocked,
		).toBe(true);
		expect(checkCommand('git rebase main', '.', workspaceRoot, restrictedSettings).blocked).toBe(
			true,
		);
		expect(
			checkCommand('git branch -D release', '.', workspaceRoot, restrictedSettings).blocked,
		).toBe(true);
		expect(
			checkCommand('git push origin :release', '.', workspaceRoot, restrictedSettings).blocked,
		).toBe(true);
		expect(
			checkCommand('git push origin main:release', '.', workspaceRoot, restrictedSettings).blocked,
		).toBe(false);
	});

	it('requires approval for wildcard and redirection commands in restricted mode', () => {
		expect(checkCommand('ls *.ts', '.', workspaceRoot, restrictedSettings).needApproval).toBe(true);
		expect(
			checkCommand('node script.js > output.txt', '.', workspaceRoot, restrictedSettings)
				.needApproval,
		).toBe(true);
		expect(
			checkCommand('pnpm test && git status', '.', workspaceRoot, restrictedSettings).needApproval,
		).toBe(true);
	});

	it('blocks command substitution and multiline payloads in restricted mode', () => {
		expect(
			checkCommand('node $(cat script.js)', '.', workspaceRoot, restrictedSettings).blocked,
		).toBe(true);
		expect(
			checkCommand('node script.js\nrm -rf .', '.', workspaceRoot, restrictedSettings).blocked,
		).toBe(true);
	});
});
