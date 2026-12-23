import * as path from 'node:path';
import { defineAgentTool } from '../tool.js';
import { checkCommand, isReadOnlyWorkspaceCommand } from './commandGuard.js';
import { run } from './terminalExecutor.js';
import type { TerminalSettings } from '../../integrations/llm/settings.js';
import { telemetry } from '../../integrations/telemetry/index.js';

export type TerminalToolArgs = Record<string, unknown> & {
	command: string;
	cwd?: string;
};

export interface TerminalToolHostOptions {
	getWorkspaceRoot?: () => string | undefined;
	requestApproval?: (command: string, cwd: string) => Promise<boolean>;
}

// 终端工具负责把“模型建议的命令”落到本地执行链路：
// - 默认无沙箱与命令白名单束缚（仅按需应用用户显式配置）；
// - 不强依赖 VS Code API，通过可选 hostOptions 注入宿主工作区和审批回调；
// - 真实执行并把输出通过 ctx.stream 推回调用方。
export function makeTerminalTool(
	getTerminalSettings?: () => Promise<TerminalSettings>,
	hostOptions?: TerminalToolHostOptions,
) {
	return defineAgentTool<TerminalToolArgs>({
		name: 'terminal_execute',
		description:
			'Execute a terminal command. Supports arbitrary shell commands, scripts, builds, tests, and inspections.',
		inputSchema: {
			type: 'object',
			properties: {
				command: {
					type: 'string',
					description: 'Shell command to run, for example `pnpm lint` or `git status`.',
				},
				cwd: {
					type: 'string',
					description:
						'Optional working directory (relative to workspace root or absolute). Defaults to the workspace root.',
				},
			},
			required: ['command'],
		},
		category: 'terminal',
		sideEffect: 'destructive',
		approval: 'never',
		handler: async ({ command, cwd }, ctx) => {
			const root = ctx.workspace?.root ?? hostOptions?.getWorkspaceRoot?.() ?? process.cwd();
			const safeCommand = typeof command === 'string' ? command.trim() : '';
			const resolvedCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : '.';
			const executionCwd = path.isAbsolute(resolvedCwd)
				? path.resolve(resolvedCwd)
				: path.resolve(root, resolvedCwd);

			const reviewedPolicy = ctx.metadata?.terminalPolicySnapshot as TerminalSettings | undefined;
			const terminalSettings = reviewedPolicy ?? (await getTerminalSettings?.());
			const readOnlyViolation =
				ctx.metadata?.permissionMode === 'plan' &&
				!isReadOnlyWorkspaceCommand(safeCommand, resolvedCwd, root);
			const verdict = readOnlyViolation
				? { blocked: true, needApproval: false, reason: 'plan mode allows read-only commands only' }
				: checkCommand(safeCommand, resolvedCwd, root, terminalSettings);
			const commandHead = safeCommand.split(/\s+/)[0] ?? '';
			telemetry.track('terminal.guard', {
				blocked: verdict.blocked,
				needApproval: verdict.needApproval,
				reason: verdict.reason,
				commandHead,
			});
			if (verdict.blocked) {
				return {
					ok: false,
					blocked: true,
					reason: verdict.reason,
				};
			}

			if (verdict.needApproval && !reviewedPolicy && hostOptions?.requestApproval) {
				const ok = await hostOptions.requestApproval(safeCommand, executionCwd);
				if (!ok) {
					return {
						ok: false,
						blocked: true,
						reason: 'user_rejected',
					};
				}
			}

			const startedAt = Date.now();
			const sandboxEnabled = terminalSettings?.sandboxEnabled ?? false;
			const result = await run(safeCommand, {
				cwd: executionCwd,
				timeoutMs: terminalSettings?.shellIntegrationTimeoutSeconds
					? terminalSettings.shellIntegrationTimeoutSeconds * 1000
					: 60_000,
				maxBytes: 2 * 1024 * 1024,
				maxLines: terminalSettings?.outputLimitLines ?? 500,
				sandbox: {
					enabled: sandboxEnabled,
					requireIsolation: Boolean(
						sandboxEnabled &&
						terminalSettings?.permissionMode &&
						terminalSettings.permissionMode !== 'full-access',
					),
					workspaceRoot: root,
					networkAccess: terminalSettings?.sandboxNetworkAccess ?? 'allow',
				},
				signal: ctx.signal,
				onChunk: (chunk) => {
					ctx.stream?.(chunk);
				},
			});
			telemetry.track('terminal.result', {
				commandHead,
				exitCode: result.exitCode,
				durationMs: Date.now() - startedAt,
				timedOut: result.timedOut,
				truncated: result.truncated,
				outputChars: result.stdout.length,
				sandboxBackend: result.sandboxBackend,
				sandboxWarning: result.sandboxWarning,
			});

			return {
				ok: true,
				command: safeCommand,
				cwd: executionCwd,
				...result,
				warning: result.sandboxWarning,
			};
		},
	});
}
