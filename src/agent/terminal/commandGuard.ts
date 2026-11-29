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
	[/\brm\s+-rf\s+\//i, 'rm-root'],
	[/:\(\)\s*\{/, 'fork-bomb'],
	[/\bcurl\b.*\|\s*(?:ba|z)?sh\b/i, 'curl-pipe-shell'],
	[/\bwget\b.*\|\s*(?:ba|z)?sh\b/i, 'wget-pipe-shell'],
	[/\bsudo\b/i, 'sudo'],
	[/>\s*\/dev\//, 'dev-redirection'],
	[/\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?|-f)(?:\s|$)/i, 'git-force-push'],
	[/\bgit\s+reset\b[^\n]*--hard(?:\s|$)/i, 'git-hard-reset'],
	[/\bgit\s+clean\b[^\n]*(?:-[a-z]*f[a-z]*|--force)(?:\s|$)/i, 'git-clean'],
	[/\bgit\s+(?:filter-branch|filter-repo|rebase)\b/i, 'git-history-rewrite'],
	[/\bgit\s+branch\b[^\n]*(?:-D|--delete)(?:\s|$)/i, 'git-delete'],
];

// 终端工具是高风险能力：模型只负责“提出命令”，是否允许执行必须由本地规则决定。
// 这里采用偏保守策略：
// - 只允许常见研发命令作为入口；
// - 命中明显危险模式时直接拒绝；
// - 对有写入、发布或全局安装倾向的命令要求额外人工确认。
const NEED_APPROVAL = [
	/\brm\b/i,
	/\bgit\s+push\b/i,
	/\bnpm\s+publish\b/i,
	/--global\b/i,
	/\s-g(\s|$)/,
	/[?*]/,
	/(?:^|[^<])>{1,2}(?!>)/,
	// 白名单只识别首个可执行文件。`;`、`&&`、`||`、管道可以在白名单命令后追加第二条命令，
	// 因此即使第一段看起来安全，也必须让用户看到完整字符串并再次确认。
	/[;&|]/,
];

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
	// 命令替换和换行可以把工具输出或第二行文本重新解释成 Shell 程序，
	// 很难靠首词 allowlist 准确审计，因此不进入审批流程，直接拒绝。
	if (/[\r\n`]|\$\(/.test(normalized.command)) {
		return {
			blocked: true,
			needApproval: false,
			reason: 'unsupported shell expansion',
		};
	}

	// 1. workspace 沙箱：禁止 cwd 逃出当前工作区。
	// path.relative 比 startsWith 更可靠，能避免 /repo 和 /repo2 这类前缀误判。
	if (
		settings?.permissionMode !== 'full-access' &&
		(relativeCwd === '..' ||
			relativeCwd.startsWith('..' + path.sep) ||
			path.isAbsolute(relativeCwd))
	) {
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
	if (isGitDeleteCommand(normalized.command) && enabledDeny.includes('git-delete')) {
		return { blocked: true, needApproval: false, reason: 'hit denylist' };
	}

	// 完全访问保留配置的拦截规则，受限模式的陌生命令进入审批。
	if (settings?.permissionMode === 'full-access') return { blocked: false, needApproval: false };
	const enabledAllow = settings?.allow ?? DEFAULT_TERMINAL_SETTINGS.allow;
	if (!ALLOW.some(([re, key]) => enabledAllow.includes(key) && re.test(normalized.command))) {
		return settings?.permissionMode
			? { blocked: false, needApproval: true, reason: 'unlisted command' }
			: { blocked: true, needApproval: false, reason: 'not in allowlist' };
	}

	// 4. 需人工审批命令：这些命令不一定危险，但可能改远端、删文件或污染全局环境。
	if (NEED_APPROVAL.some((re) => re.test(normalized.command))) {
		return { blocked: false, needApproval: true };
	}

	return { blocked: false, needApproval: false };
}

export function terminalToolNeedsApproval(
	args: Record<string, unknown>,
	root: string,
	settings: TerminalSettings,
): boolean {
	const command = typeof args.command === 'string' ? args.command.trim() : '';
	const cwd = typeof args.cwd === 'string' ? args.cwd.trim() || '.' : '.';
	const verdict = checkCommand(command, cwd, root, settings);
	if (verdict.blocked || settings.permissionMode === 'full-access') return false;
	if (verdict.needApproval) return true;
	return !isReadOnlyWorkspaceCommand(command, cwd, root);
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
/**
 * 检查命令是否为 Git 删除命令
 * @param command 命令字符串
 * @returns 是否为 Git 删除命令
 */
function isGitDeleteCommand(command: string): boolean {
	const tokens = command.trim().split(/\s+/);
	if (tokens[0] !== 'git') {
		return false;
	}
	const subcommandIndex = tokens.findIndex((token, index) => index > 0 && !token.startsWith('-'));
	if (subcommandIndex < 0) {
		return false;
	}
	const subcommand = tokens[subcommandIndex];
	const args = tokens.slice(subcommandIndex + 1);
	if (subcommand === 'branch') {
		return args.some((token) => token === '-D' || token === '--delete');
	}
	if (subcommand !== 'push') {
		return false;
	}
	return (
		args.some((token) => token === '--delete' || token === '-d') ||
		args.some((token) => /^:[^:]+$/.test(token))
	);
}
