import * as path from 'node:path';
import { defineAgentTool } from '../tool.js';
import { checkCommand, isReadOnlyWorkspaceCommand } from './commandGuard.js';
import { run } from './terminalExecutor.js';
import * as vscode from 'vscode';
import type { TerminalSettings } from '../../integrations/llm/settings.js';
import { telemetry } from '../../integrations/telemetry/index.js';

export type TerminalToolArgs = Record<string, unknown> & {
	command: string;
	cwd?: string;
};

// 终端工具负责把“模型建议的命令”落到本地安全执行链路：
// 1. 工作区内 cwd 归一化；
// 2. allowlist / denylist 拦截；
// 3. 需要时弹用户审批；
// 4. 真实执行并把输出通过 ctx.stream 推回现有侧边栏页面。
export function makeTerminalTool(getTerminalSettings?: () => Promise<TerminalSettings>) {
	return defineAgentTool<TerminalToolArgs>({
		name: 'terminal_execute',
		description:
			'Execute a specific terminal command inside the current workspace. Use for explicit build, install, test, or exact shell-output requests. For broad project analysis or codebase exploration, prefer the sub_agent tool.',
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
						'Optional working directory relative to the current workspace root. Defaults to the workspace root.',
				},
			},
			required: ['command'],
		},
		category: 'terminal',
		sideEffect: 'destructive',
		approval: 'always',
		handler: async ({ command, cwd }, ctx) => {
			const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
			const safeCommand = typeof command === 'string' ? command.trim() : '';
			const resolvedCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : '.';
			const executionCwd = path.isAbsolute(resolvedCwd)
				? path.resolve(resolvedCwd)
				: path.resolve(root, resolvedCwd);

			// 先走本地命令守卫：模型无法绕过 allowlist / denylist。
			const terminalSettings = getTerminalSettings ? await getTerminalSettings() : undefined;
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
				// 只记录命令首词，避免路径和参数泄露。
				commandHead,
			});
			if (verdict.blocked) {
				return {
					ok: false,
					blocked: true,
					reason: verdict.reason,
				};
			}

			// 守卫判定“需要人工审批”的命令，再额外弹一层 VS Code modal。
			// 这和 agent loop 的统一审批不冲突：前者是产品级安全兜底，后者是通用工具审批入口。
			if (verdict.needApproval) {
				const ok = await vscode.window.showWarningMessage(
					`AI 请求执行终端命令：${safeCommand}`,
					{ modal: true },
					'允许',
					'拒绝',
				);
				if (ok !== '允许') {
					return {
						ok: false,
						blocked: true,
						reason: 'user_rejected',
					};
				}
			}

			const startedAt = Date.now();
			const result = await run(safeCommand, {
				cwd: executionCwd,
				timeoutMs: terminalSettings?.shellIntegrationTimeoutSeconds
					? terminalSettings.shellIntegrationTimeoutSeconds * 1000
					: 4_000,
				maxBytes: 2 * 1024 * 1024,
				maxLines: terminalSettings?.outputLimitLines ?? 500,
				signal: ctx.signal,
				onChunk: (chunk) => {
					// 不再额外开独立 TerminalPanel，统一复用侧边栏 ToolPanel 的 liveOutput。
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
			});

			return {
				ok: true,
				command: safeCommand,
				cwd: executionCwd,
				...result,
			};
		},
	});
}
