import { describe, expect, it } from 'vitest';
import {
	nativeApprovalResponse,
	nativeThreadPermissions,
	readNativeApproval,
} from '../agent/executors/codex/permissions.js';
import { checkCommand, terminalToolNeedsApproval } from '../agent/terminal/commandGuard.js';
import { buildSandboxedLaunch } from '../agent/terminal/sandbox.js';
import {
	DEFAULT_TERMINAL_SETTINGS,
	normalizeLLMSettings,
	TERMINAL_DENY_OPTIONS,
} from '../integrations/llm/settings.js';

describe('execution permissions', () => {
	it('defaults to full-access with OS sandbox disabled, while allowing explicit opt-in restrictions', () => {
		const defaults = normalizeLLMSettings({}).terminalSettings;
		expect(defaults).toMatchObject({
			permissionMode: 'full-access',
			sandboxEnabled: false,
			sandboxNetworkAccess: 'allow',
		});

		expect(
			normalizeLLMSettings({
				terminalSettings: {
					...DEFAULT_TERMINAL_SETTINGS,
					permissionMode: 'ask',
					sandboxEnabled: true,
					sandboxNetworkAccess: 'deny',
				},
			}).terminalSettings,
		).toMatchObject({
			permissionMode: 'ask',
			sandboxEnabled: true,
			sandboxNetworkAccess: 'deny',
		});

		expect(
			normalizeLLMSettings({
				terminalSettings: {
					...DEFAULT_TERMINAL_SETTINGS,
					permissionMode: 'full-access',
					sandboxEnabled: true,
				},
			}).terminalSettings,
		).toMatchObject({ permissionMode: 'full-access', sandboxEnabled: false });
	});

	it('pins the native sandbox and reviewer for each mode', () => {
		expect(nativeThreadPermissions('ask')).toEqual({
			sandbox: 'workspace-write',
			approvalPolicy: 'on-request',
			approvalsReviewer: 'user',
			config: { 'sandbox_workspace_write.network_access': false },
		});
		expect(nativeThreadPermissions('auto-review')).toMatchObject({
			approvalsReviewer: 'auto_review',
		});
		expect(nativeThreadPermissions('full-access')).toEqual({
			sandbox: 'danger-full-access',
			approvalPolicy: 'never',
		});
		expect(nativeThreadPermissions('read-only')).toEqual({
			sandbox: 'read-only',
			approvalPolicy: 'never',
		});
	});

	it('grants only the permissions requested on the approved turn', () => {
		const request = readNativeApproval('item/permissions/requestApproval', {
			permissions: { network: { enabled: true }, fileSystem: null, extra: true },
		});
		expect(request?.kind).toBe('permissions');
		const grant = request && 'permissions' in request ? request.permissions : undefined;
		expect(nativeApprovalResponse(true, grant)).toEqual({
			permissions: { network: { enabled: true } },
			scope: 'turn',
		});
		expect(nativeApprovalResponse(false, grant)).toEqual({ permissions: {}, scope: 'turn' });
		expect(nativeApprovalResponse(false)).toEqual({ decision: 'decline' });
	});

	it('skips approval for workspace reads and asks once on unfamiliar commands in restricted modes', () => {
		const root = '/project';
		for (const permissionMode of ['ask', 'auto-review'] as const) {
			const settings = { ...DEFAULT_TERMINAL_SETTINGS, permissionMode };
			expect(terminalToolNeedsApproval({ command: 'git status' }, root, settings)).toBe(false);
			expect(terminalToolNeedsApproval({ command: 'python3 -m unittest' }, root, settings)).toBe(
				true,
			);
			expect(checkCommand('python3 -m unittest', '.', root, settings)).toMatchObject({
				blocked: false,
				needApproval: true,
			});
			expect(checkCommand('pwd', '/outside', root, settings).blocked).toBe(true);
		}
		const settings = { ...DEFAULT_TERMINAL_SETTINGS, permissionMode: 'full-access' as const };
		expect(checkCommand('python3 -V', '/outside', root, settings).blocked).toBe(false);
		expect(terminalToolNeedsApproval({ command: 'python3 -V' }, root, settings)).toBe(false);
		expect(checkCommand('git push --force', '.', root, settings).blocked).toBe(false);
		const withDeny = {
			...settings,
			deny: TERMINAL_DENY_OPTIONS.map((option) => option.value),
		};
		expect(checkCommand('git push --force', '.', root, withDeny).blocked).toBe(true);
	});

	it('requires an OS backend for an explicit restricted policy on Windows', () => {
		const policy = {
			enabled: true,
			requireIsolation: true,
			networkAccess: 'deny' as const,
			workspaceRoot: '/project',
		};
		expect(() => buildSandboxedLaunch('sh', [], policy, 'win32')).toThrow(
			'no configured sandbox backend',
		);
		expect(buildSandboxedLaunch('sh', [], { ...policy, enabled: false }, 'win32').backend).toBe(
			'none',
		);
	});
});
