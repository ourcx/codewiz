import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import type {
	SubAgentPermissionMode,
	SubAgentProvider,
	SubAgentRunRequest,
	SubAgentRunResult,
} from '../types.js';
import { DEFAULT_TIMEOUT_MS, MAX_OUTPUT_CHARS } from '../constant.js';
import {
	buildMissingReportMessage,
	buildSubAgentEnv,
	buildSubAgentPrompt,
	createReportFilePath,
	readReport,
} from '../common.js';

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
