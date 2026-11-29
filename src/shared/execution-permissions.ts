export type ExecutionPermissionMode = 'ask' | 'auto-review' | 'full-access';

export const EXECUTION_PERMISSION_OPTIONS = [
	{ value: 'ask', label: '请求批准' },
	{ value: 'auto-review', label: '帮我批准' },
	{ value: 'full-access', label: '完全访问权限' },
] as const;

export function isExecutionPermissionMode(value: unknown): value is ExecutionPermissionMode {
	return value === 'ask' || value === 'auto-review' || value === 'full-access';
}

export function resolveExecutionPermissionMode(mode?: unknown): ExecutionPermissionMode {
	// 旧开关只控制内置终端，不能据此授予 Codex 或 TraeX 完全权限。
	return isExecutionPermissionMode(mode) ? mode : 'ask';
}
