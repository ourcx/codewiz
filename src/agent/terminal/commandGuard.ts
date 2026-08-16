import * as path from 'node:path';
import {
	DEFAULT_TERMINAL_SETTINGS,
	type TerminalSettings,
} from '../../integrations/llm/settings.js';

const ALLOW = [
	[/^pnpm(\s|$)/, 'pnpm'],
	[/^npm(\s|$)/, 'npm'],
	[/^yarn(\s|$)/, 'yarn'],
	[/^git(\s|$)/, 'git'],
	[/^node(\s|$)/, 'node'],
	[/^npx(\s|$)/, 'npx'],
	[/^tsc(\s|$)/, 'tsc'],
	[/^ls(\s|$)/, 'ls'],
	[/^pwd(\s|$)/, 'pwd'],
	[/^cat(\s|$)/, 'cat'],
] as const;

const DENY_RULES: Array<[RegExp, string]> = [
	[/\brm\s+-rf\s+\//, 'rm-root'],
	[/:\(\)\s*\{/, 'fork-bomb'],
	[/\bcurl\b.*\|\s*sh/, 'curl-pipe-shell'],
	[/\bwget\b.*\|\s*sh/, 'wget-pipe-shell'],
	[/\bsudo\b/, 'sudo'],
	[/>\s*\/dev\//, 'dev-redirection'],
	[/\bgit\s+push\s+--force\b/, 'git-force-push'],
];

// 终端工具是高风险能力：模型只负责“提出命令”，是否允许执行必须由本地规则决定。
// 这里采用偏保守策略：
// - 只允许常见研发命令作为入口；
// - 命中明显危险模式时直接拒绝；
// - 对有写入、发布或全局安装倾向的命令要求额外人工确认。
const NEED_APPROVAL = [/\brm\b/, /\bgit\s+push\b/, /\bnpm\s+publish\b/, /--global\b/, /\s-g(\s|$)/];

export interface Verdict {
	blocked: boolean;
	needApproval: boolean;
	reason?: string;
}

export function isReadOnlyWorkspaceCommand(
	command: string,
	cwd: string,
	workspaceRoot: string,
): boolean {
	const trimmed = command.trim();
	if (!trimmed || /[;&|><`$]/.test(trimmed)) {
		return false;
	}

	const resolvedRoot = path.resolve(workspaceRoot);
	const resolvedCwd = path.isAbsolute(cwd) ? path.resolve(cwd) : path.resolve(workspaceRoot, cwd);
	if (!isInside(resolvedCwd, resolvedRoot)) {
		return false;
	}

	const tokens = trimmed.split(/\s+/);
	const executable = tokens[0];
	if (executable === 'pwd') {
		return tokens.length === 1;
	}
	if (executable === 'ls' || executable === 'cat') {
		const paths = tokens.slice(1).filter((token) => !token.startsWith('-'));
		return (
			(executable !== 'cat' || paths.length > 0) &&
			paths.every((item) => isInside(path.resolve(resolvedCwd, item), resolvedRoot))
		);
	}
	if (executable !== 'git' || tokens.includes('-c')) {
		return false;
	}
	if (tokens.slice(2).some((token) => token.startsWith('/') || token.startsWith('..'))) {
		return false;
	}

	const subcommand = tokens[1];
	if (subcommand === 'status' || subcommand === 'log' || subcommand === 'show') {
		return !tokens.some((token) => token.startsWith('--output'));
	}
	if (subcommand === 'diff' || subcommand === 'grep' || subcommand === 'ls-files') {
		return !tokens.some((token) => token.startsWith('--output'));
	}
	if (subcommand === 'rev-parse') {
		return true;
	}
	if (subcommand === 'branch') {
		return tokens.length === 2 || tokens.slice(2).every((token) => token.startsWith('-'));
	}
	return false;
}

export function checkCommand(
	command: string,
	cwd: string,
	workspaceRoot: string,
	settings?: TerminalSettings,
): Verdict {
	const cmd = command.trim();
	const resolvedRoot = path.resolve(workspaceRoot);
	const baseCwd = path.resolve(workspaceRoot, cwd);
	const normalized = normalizeCommandContext(cmd, baseCwd);
	const relativeCwd = path.relative(resolvedRoot, normalized.cwd);

	if (!normalized.command) {
		return { blocked: true, needApproval: false, reason: 'empty command' };
	}

	// 1. workspace 沙箱：禁止 cwd 逃出当前工作区。
	// path.relative 比 startsWith 更可靠，能避免 /repo 和 /repo2 这类前缀误判。
	if (relativeCwd.startsWith('..') || path.isAbsolute(relativeCwd)) {
		return { blocked: true, needApproval: false, reason: 'cwd escapes workspace' };
	}

	// 2. 黑名单 / 危险模式：命中后不再走审批，直接拒绝。
	const enabledDeny = settings?.deny ?? DEFAULT_TERMINAL_SETTINGS.deny;
	if (DENY_RULES.some(([re, key]) => enabledDeny.includes(key) && re.test(normalized.command))) {
		return { blocked: true, needApproval: false, reason: 'hit denylist' };
	}
	if (matchesCustomDenyCommand(normalized.command, settings?.customDenyCommand)) {
		return { blocked: true, needApproval: false, reason: 'hit custom denylist' };
	}

	// 3. 白名单：非白名单命令默认拦截，后续如果要扩能力再显式加入。
	const enabledAllow = settings?.allow ?? DEFAULT_TERMINAL_SETTINGS.allow;
	if (!ALLOW.some(([re, key]) => enabledAllow.includes(key) && re.test(normalized.command))) {
		return { blocked: true, needApproval: false, reason: 'not in allowlist' };
	}

	// 4. 需人工审批命令：这些命令不一定危险，但可能改远端、删文件或污染全局环境。
	if (NEED_APPROVAL.some((re) => re.test(normalized.command))) {
		return { blocked: false, needApproval: true };
	}

	return { blocked: false, needApproval: false };
}

function isInside(candidate: string, root: string): boolean {
	const relative = path.relative(root, candidate);
	return !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * 检查命令是否命中自定义拦截列表
 * @param command 命令字符串
 * @param customDenyCommand 自定义拦截列表，多个命令用逗号或换行分隔
 * @returns 命令是否命中自定义拦截列表
 */
function matchesCustomDenyCommand(command: string, customDenyCommand?: string): boolean {
	const patterns = customDenyCommand
		?.split(/[\n,]/)
		.map((item) => item.trim())
		.filter(Boolean);

	return (
		patterns?.some((pattern) => command === pattern || command.startsWith(`${pattern} `)) ?? false
	);
}

/**
 * 规范命令上下文，处理 cd 命令
 * @param command 命令字符串
 * @param baseCwd 基础工作目录
 * @param workspaceRoot 工作区根目录
 * @returns 规范后的命令上下文
 */
function normalizeCommandContext(
	command: string,
	baseCwd: string,
): { command: string; cwd: string } {
	// 允许一种受控的“先切目录再执行”形式：
	// `cd codewiz && git status`
	// 这样模型即使没学会用 cwd 参数，也能进入工作区内的子仓库。
	// 这里只接受单个 cd + && + 一条后续命令，避免把它变成绕过守卫的通道。
	const cdPrefixMatch = command.match(/^cd\s+(.+?)\s*&&\s*(.+)$/);
	if (!cdPrefixMatch) {
		return { command, cwd: baseCwd };
	}

	const [, rawTarget, nextCommand] = cdPrefixMatch;
	const target = rawTarget.trim();
	// 拒绝带变量展开、重定向和额外控制符的 cd 目标，只允许普通路径。
	if (!target || /[$`;&|><]/.test(target)) {
		return { command, cwd: baseCwd };
	}

	const nextCwd = path.resolve(baseCwd, target);
	return {
		command: nextCommand.trim(),
		cwd: nextCwd,
	};
}
