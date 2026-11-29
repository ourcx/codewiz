import type { ExecutionPermissionMode } from '../../../shared/execution-permissions.js';
import { asRecord, asString } from './protocol.js';

export function nativeThreadPermissions(mode: ExecutionPermissionMode | 'read-only') {
	if (mode === 'read-only') {
		return { sandbox: 'read-only', approvalPolicy: 'never' } as const;
	}
	if (mode === 'full-access') {
		return { sandbox: 'danger-full-access', approvalPolicy: 'never' } as const;
	}
	return {
		sandbox: 'workspace-write',
		approvalPolicy: 'on-request',
		approvalsReviewer: mode === 'auto-review' ? 'auto_review' : 'user',
		config: { 'sandbox_workspace_write.network_access': false },
	} as const;
}

export function readNativeApproval(method: string, rawParams: unknown) {
	const params = asRecord(rawParams) ?? {};
	const reason = asString(params.reason);
	const cwd = asString(params.cwd);
	if (method === 'item/commandExecution/requestApproval') {
		const command =
			asString(params.command) ??
			(Array.isArray(params.command) ? params.command.join(' ') : undefined);
		const network = asRecord(params.networkApprovalContext);
		const target = asString(network?.host) ?? command;
		return {
			kind: 'command' as const,
			command,
			cwd,
			target,
			summary: [reason || '批准执行命令', target].filter(Boolean).join(' · '),
		};
	}
	if (method === 'item/fileChange/requestApproval') {
		const target = asString(params.grantRoot);
		return {
			kind: 'file_change' as const,
			target,
			cwd,
			summary: [reason || '批准修改文件', target].filter(Boolean).join(' · '),
		};
	}
	if (method === 'item/permissions/requestApproval') {
		const requested = asRecord(params.permissions);
		const network = asRecord(requested?.network);
		const fileSystem = asRecord(requested?.fileSystem);
		const permissions = { ...(network && { network }), ...(fileSystem && { fileSystem }) };
		const target = JSON.stringify(permissions);
		return {
			kind: 'permissions' as const,
			permissions,
			target,
			cwd,
			summary: [reason || '批准追加本轮权限', target].join(' · '),
		};
	}
	return undefined;
}

export function nativeApprovalResponse(approved: boolean, permissions?: Record<string, unknown>) {
	return permissions === undefined
		? { decision: approved ? 'accept' : 'decline' }
		: { permissions: approved ? permissions : {}, scope: 'turn' };
}
