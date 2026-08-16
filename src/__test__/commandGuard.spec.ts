import { describe, expect, it } from 'vitest';

import { isReadOnlyWorkspaceCommand } from '../agent/terminal/commandGuard.js';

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
