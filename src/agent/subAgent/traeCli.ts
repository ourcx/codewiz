import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type {
	SubAgentPermissionMode,
	SubAgentProvider,
	SubAgentRunRequest,
	SubAgentRunResult,
	SubAgentSharedContext,
} from './types.js';
import {
	DEFAULT_TIMEOUT_MS,
	MAX_CONTEXT_CHARS,
	MAX_MESSAGE_CHARS,
	MAX_OUTPUT_CHARS,
	MAX_REPORT_CHARS,
} from './constant.js';

/**
 * trae-cli 子代理提供器
 */
export class TraeCliSubAgentProvider implements SubAgentProvider {
	readonly id = 'trae-cli';
	readonly label = 'TRAE CLI';

	constructor(private readonly getTimeoutMs: () => number = () => DEFAULT_TIMEOUT_MS) {}

	async run(request: SubAgentRunRequest): Promise<SubAgentRunResult> {
		const workspaceRoot = request.sharedContext.workspaceRoot ?? process.cwd();
		const prompt = buildSubAgentPrompt(request);
		const reportFile = await createReportFilePath();
		try {
			const args = buildTraeExecArgs(request.permissionMode, workspaceRoot, reportFile);
			const result = await runTraeCli(
				args,
				prompt,
				workspaceRoot,
				request.signal,
				Math.max(30_000, this.getTimeoutMs()),
				(chunk) => {
					request.onChunk?.(chunk);
				},
			);
			const report = await readReport(reportFile);

			return {
				ok: result.exitCode === 0,
				exitCode: result.exitCode,
				timedOut: result.timedOut,
				permissionMode: request.permissionMode,
				sandboxMode: request.permissionMode === 'plan' ? 'read-only' : undefined,
				workspaceRoot,
				report: report || buildMissingReportMessage(result.output),
			};
		} finally {
			void fs.rm(path.dirname(reportFile), { recursive: true, force: true });
		}
	}
}

/**
 * 创建报告文件路径
 * @returns 报告文件路径
 * @description 创建报告文件路径，用于存储子代理执行结果的报告。
 */
async function createReportFilePath(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codewiz-sub-agent-'));
	return path.join(dir, 'report.md');
}
/**
 * 构建 trae-cli 执行参数
 * @param mode 子代理权限模式
 * @param workspaceRoot 工作根目录
 * @param reportFile 报告文件路径
 * @returns trae-cli 执行参数
 * @description 构建 trae-cli 执行参数，用于委托任务给本地子代理。
 */
function buildTraeExecArgs(
	mode: SubAgentPermissionMode,
	workspaceRoot: string,
	reportFile: string,
): string[] {
	const args = ['exec', '--ephemeral', '--color', 'never'];
	if (mode === 'plan') {
		args.push('--sandbox', 'read-only');
	}
	args.push('--cd', workspaceRoot, '--output-last-message', reportFile, '-');
	return args;
}
/**
 * 构建子代理提示
 * @param request 子代理运行请求
 * @returns 子代理提示
 * @description 构建子代理提示，用于委托任务给本地子代理。
 */
function buildSubAgentPrompt(request: SubAgentRunRequest): string {
	const { task, focusFiles, sharedContext } = request;
	const parts = [
		'You are a local sub-agent called by codeWiz.',
		'Write a concise final report for the parent codeWiz agent. Only the final report will be returned upstream; intermediate conversation and tool logs must not be included.',
		'The report should include findings, evidence, decisions, and suggested next steps when relevant.',
		'Do not assume access to secrets. Do not include API keys or hidden credentials in the output.',
		'',
		'## Delegated Task',
		task,
	];

	if (focusFiles.length > 0) {
		parts.push('', '## Focus Files', ...focusFiles.map((file) => `- ${path.normalize(file)}`));
	}

	appendSharedContext(parts, sharedContext);
	return parts.join('\n');
}
/**
 * 追加子代理共享上下文
 * @param parts 子代理提示数组
 * @param sharedContext 子代理共享上下文
 * @description 追加子代理共享上下文到子代理提示中，用于委托任务给本地子代理。
 */
function appendSharedContext(parts: string[], sharedContext: SubAgentSharedContext): void {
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
			truncate(editor.content, MAX_CONTEXT_CHARS),
		);
	}

	if (sharedContext.recentMessages?.length) {
		parts.push('', '## Recent codeWiz Conversation');
		for (const message of sharedContext.recentMessages) {
			parts.push(`[${message.role}] ${truncate(message.content, MAX_MESSAGE_CHARS)}`);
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
/**
 * 读取报告文件
 * @param file 报告文件路径
 * @returns 报告文件内容
 * @description 读取报告文件内容，确保不超过最大字符数。
 */
async function readReport(file: string): Promise<string> {
	try {
		return truncate((await fs.readFile(file, 'utf8')).trim(), MAX_REPORT_CHARS);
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
function buildMissingReportMessage(rawOutput: string): string {
	const tail = rawOutput.trim().split('\n').slice(-20).join('\n');
	return ['子代理没有生成最终报告。', tail ? '以下是子代理进程输出尾部，供排障使用：' : '', tail]
		.filter(Boolean)
		.join('\n');
}
/**
 * 运行 trae-cli
 * @param args trae-cli 执行参数
 * @param prompt 子代理提示
 * @param cwd 工作根目录
 * @param signal 取消信号
 * @param onChunk 输出回调函数
 * @returns 子代理进程执行结果
 * @description 运行 trae-cli，委托任务给本地子代理。
 */
function runTraeCli(
	args: string[],
	prompt: string,
	cwd: string,
	signal: AbortSignal,
	timeoutMs: number,
	onChunk: (chunk: string) => void,
): Promise<{ exitCode: number; timedOut: boolean; output: string }> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			resolve({ exitCode: 130, timedOut: false, output: '' });
			return;
		}

		const child = spawn(process.env.TRAE_CLI_PATH || 'trae-cli', args, {
			cwd,
			env: buildSubAgentEnv(),
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		let output = '';
		let timedOut = false;
		let settled = false;

		const finish = (result: { exitCode: number; timedOut: boolean }) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			signal.removeEventListener('abort', onAbort);
			resolve({ ...result, output });
		};
		const onAbort = () => {
			child.kill();
			finish({ exitCode: 130, timedOut: false });
		};
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill();
		}, timeoutMs);

		const append = (chunk: Buffer | string) => {
			const text = chunk.toString();
			if (output.length < MAX_OUTPUT_CHARS) {
				output += text.slice(0, MAX_OUTPUT_CHARS - output.length);
			}
			onChunk(text);
		};

		signal.addEventListener('abort', onAbort, { once: true });
		child.stdout.on('data', append);
		child.stderr.on('data', append);
		child.on('error', (error) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			signal.removeEventListener('abort', onAbort);
			reject(new Error(`无法启动 trae-cli: ${error.message}`));
		});
		child.on('close', (code) => finish({ exitCode: code ?? 1, timedOut }));
		child.stdin.end(prompt);
	});
}
/**
 * 构建子代理环境变量
 * @returns 子代理环境变量
 * @description 构建子代理环境变量，用于委托任务给本地子代理。
 */
function buildSubAgentEnv(): NodeJS.ProcessEnv {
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
