import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import {
	MAX_CONTEXT_CHARS,
	MAX_MESSAGE_CHARS,
	MAX_REPORT_CHARS,
} from '../../integrations/constant.js';
import type { SubAgentRunRequest, SubAgentSharedContext } from './types.js';

export type SubAgentTextLimits = {
	maxContextChars: number;
	maxMessageChars: number;
	maxReportChars: number;
};

const DEFAULT_TEXT_LIMITS: SubAgentTextLimits = {
	maxContextChars: MAX_CONTEXT_CHARS,
	maxMessageChars: MAX_MESSAGE_CHARS,
	maxReportChars: MAX_REPORT_CHARS,
};

/**
 * 创建报告文件路径
 * @returns 报告文件路径
 * @description 创建报告文件路径，用于存储子代理执行结果的报告。
 */
export async function createReportFilePath(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codewiz-sub-agent-'));
	return path.join(dir, 'report.md');
}

/**
 * 构建子代理提示
 * @param request 子代理运行请求
 * @returns 子代理提示
 * @description 构建子代理提示，用于委托任务给本地子代理。
 */
export function buildSubAgentPrompt(
	request: SubAgentRunRequest,
	limits: SubAgentTextLimits = DEFAULT_TEXT_LIMITS,
): string {
	const { task, focusFiles, sharedContext } = request;
	const parts = [
		'You are a local sub-agent called by codeWiz.',
		'Your final response must satisfy the structured SubAgentResult contract supplied by the caller.',
		'Do not return Markdown or free-form prose as the final response.',
		'Keep the result concise and include verifiable evidence references when available.',
		'Do not assume access to secrets. Do not include API keys or hidden credentials in the output.',
		'',
		'## Delegated Task',
		task,
	];

	if (focusFiles.length > 0) {
		parts.push('', '## Focus Files', ...focusFiles.map((file) => `- ${path.normalize(file)}`));
	}

	appendSharedContext(parts, sharedContext, limits);
	return parts.join('\n');
}

/**
 * 读取报告文件
 * @param file 报告文件路径
 * @returns 报告文件内容
 * @description 读取报告文件内容，确保不超过最大字符数。
 */
export async function readReport(
	file: string,
	maxReportChars: number = MAX_REPORT_CHARS,
): Promise<string> {
	try {
		return truncate((await fs.readFile(file, 'utf8')).trim(), maxReportChars);
	} catch {
		return '';
	}
}

/**
 * 构建缺失报告消息
 * @param rawOutput 子代理进程输出
 * @returns 缺失报告消息
 * @description 构建缺失报告消息，用于报告子代理没有生成最终报告。
 */
export function buildMissingReportMessage(rawOutput: string): string {
	const tail = rawOutput.trim().split('\n').slice(-20).join('\n');
	return ['子代理没有生成最终报告。', tail ? '以下是子代理进程输出尾部，供排障使用：' : '', tail]
		.filter(Boolean)
		.join('\n');
}

/**
 * 构建子代理环境变量
 * @returns 子代理环境变量
 * @description 构建子代理环境变量，用于委托任务给本地子代理。
 */
export function buildSubAgentEnv(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	const home = env.HOME;
	const pathEntries = [
		home ? path.join(home, '.local', 'bin') : undefined,
		'/opt/homebrew/bin',
		'/usr/local/bin',
		'/usr/bin',
		'/bin',
		'/usr/sbin',
		'/sbin',
		env.PATH,
	].filter((entry): entry is string => Boolean(entry));
	env.PATH = pathEntries.join(':');
	return env;
}

/**
 * 追加子代理共享上下文
 * @param parts 子代理提示数组
 * @param sharedContext 子代理共享上下文
 * @description 追加子代理共享上下文到子代理提示中，用于委托任务给本地子代理。
 */
function appendSharedContext(
	parts: string[],
	sharedContext: SubAgentSharedContext,
	limits: SubAgentTextLimits,
): void {
	if (sharedContext.workspaceRoot) {
		parts.push('', '## Workspace Root', sharedContext.workspaceRoot);
	}

	if (sharedContext.editorContext) {
		const editor = sharedContext.editorContext;
		parts.push(
			'',
			'## Shared Editor Context',
			`Title: ${editor.title}`,
			`File: ${editor.fileName}`,
			`Language: ${editor.language}`,
			'Content:',
			truncate(editor.content, limits.maxContextChars),
		);
	}

	if (sharedContext.recentMessages?.length) {
		parts.push('', '## Recent codeWiz Conversation');
		for (const message of sharedContext.recentMessages) {
			parts.push(`[${message.role}] ${truncate(message.content, limits.maxMessageChars)}`);
		}
	}
}

/**
 * 截断字符串
 * @param value 要截断的字符串
 * @param maxChars 截断后的最大字符数
 * @returns 截断后的字符串
 * @description 截断字符串，确保不超过最大字符数。
 */
function truncate(value: string, maxChars: number): string {
	if (value.length <= maxChars) {
		return value;
	}
	return `${value.slice(0, maxChars)}\n...[truncated ${value.length - maxChars} chars]`;
}
