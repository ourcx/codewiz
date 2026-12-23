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
	// 默认开放完全访问权限（关闭沙箱与白名单束缚），保留 ask/auto-review 供显式收紧。
	return isExecutionPermissionMode(mode) ? mode : 'full-access';
}
