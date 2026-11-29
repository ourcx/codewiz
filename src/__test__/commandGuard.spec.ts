import { describe, expect, it } from 'vitest';

import { checkCommand, isReadOnlyWorkspaceCommand } from '../agent/terminal/commandGuard.js';

const workspaceRoot = '/workspace/project';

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
	it('blocks destructive Git operations', () => {
		expect(checkCommand('git reset --hard HEAD~1', '.', workspaceRoot).blocked).toBe(true);
		expect(checkCommand('git clean -fd', '.', workspaceRoot).blocked).toBe(true);
		expect(checkCommand('git push -f origin main', '.', workspaceRoot).blocked).toBe(true);
		expect(checkCommand('git rebase main', '.', workspaceRoot).blocked).toBe(true);
		expect(checkCommand('git branch -D release', '.', workspaceRoot).blocked).toBe(true);
		expect(checkCommand('git push origin :release', '.', workspaceRoot).blocked).toBe(true);
		expect(checkCommand('git push origin main:release', '.', workspaceRoot).blocked).toBe(false);
	});

	it('requires approval for wildcard and redirection commands', () => {
		expect(checkCommand('ls *.ts', '.', workspaceRoot).needApproval).toBe(true);
		expect(checkCommand('node script.js > output.txt', '.', workspaceRoot).needApproval).toBe(true);
		expect(checkCommand('pnpm test && git status', '.', workspaceRoot).needApproval).toBe(true);
	});

	it('blocks command substitution and multiline payloads', () => {
		expect(checkCommand('node $(cat script.js)', '.', workspaceRoot).blocked).toBe(true);
		expect(checkCommand('node script.js\nrm -rf .', '.', workspaceRoot).blocked).toBe(true);
	});
});
