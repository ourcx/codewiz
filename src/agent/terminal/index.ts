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
			const root =
				ctx.workspace?.root ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
			const safeCommand = typeof command === 'string' ? command.trim() : '';
			const resolvedCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : '.';
			const executionCwd = path.isAbsolute(resolvedCwd)
				? path.resolve(resolvedCwd)
				: path.resolve(root, resolvedCwd);

			// 先走本地命令守卫：模型无法绕过 allowlist / denylist。
			// 审批和执行共用宿主本轮保存的规则，设置页的编辑从下一轮生效。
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

			// 主对话和 Gemini 任务已通过统一审批，其它调用入口保留这里的确认。
			if (verdict.needApproval && !reviewedPolicy) {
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
			// 命令守卫只判断“是否允许尝试执行”，真正的资源边界由 terminalExecutor
			// 在 spawn 前施加到整个进程树。两层不能互相替代：
			// - 守卫负责可解释的黑白名单和用户确认；
			// - OS 沙箱负责阻止脚本、别名或子进程绕过字符串规则后写到工作区外。
			const result = await run(safeCommand, {
				cwd: executionCwd,
				timeoutMs: terminalSettings?.shellIntegrationTimeoutSeconds
					? terminalSettings.shellIntegrationTimeoutSeconds * 1000
					: 4_000,
				maxBytes: 2 * 1024 * 1024,
				maxLines: terminalSettings?.outputLimitLines ?? 500,
				sandbox: {
					// 旧配置缺少 sandboxEnabled 时默认启用，安全升级不能要求用户重新保存设置。
					enabled: terminalSettings?.sandboxEnabled ?? true,
					requireIsolation: Boolean(terminalSettings?.permissionMode),
					workspaceRoot: root,
					// 默认 deny；安装依赖等确需联网的任务由用户在设置中显式放开。
					networkAccess: terminalSettings?.sandboxNetworkAccess ?? 'deny',
				},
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
