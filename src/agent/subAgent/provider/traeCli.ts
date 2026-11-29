import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { DEFAULT_TIMEOUT_MS } from '../../../integrations/constant.js';
import {
	DEFAULT_CODEWIZ_SETTINGS,
	DEFAULT_TERMINAL_SETTINGS,
	type CodeWizSettings,
	type TerminalSettings,
} from '../../../integrations/llm/settings.js';
import { buildSandboxedLaunch } from '../../terminal/sandbox.js';
import type {
	SubAgentPermissionMode,
	SubAgentProvider,
	SubAgentRunRequest,
	SubAgentRunResult,
} from '../types.js';
import {
	buildSubAgentEnv,
	buildSubAgentPrompt,
	createReportFilePath,
	readReport,
} from '../common.js';
import {
	failedSubAgentResult,
	parseSubAgentResultJson,
	SUB_AGENT_RESULT_SCHEMA,
} from '../contract.js';
import { enforceEvidenceProvenance, EvidenceLedger } from '../evidence.js';

// TODO 目前这个子代理运行不起来，并且工具偏向使用子代理，这个很有错误

/**
 * trae-cli 子代理提供器
 */
export class TraeCliSubAgentProvider implements SubAgentProvider {
	readonly id = 'trae-cli';
	readonly label = 'TRAE CLI';

	constructor(
		private readonly getTimeoutMs: () => number = () => DEFAULT_TIMEOUT_MS,
		private readonly getCodeWizSettings: () =>
			Partial<CodeWizSettings> | Promise<Partial<CodeWizSettings>> = () => ({}),
		// trae-cli 本身是可调用 Shell/工具的 Agent 进程，必须继承和 terminal_execute 相同的
		// 本地沙箱开关与网络策略，不能因为它是“子代理”就绕过宿主侧防护。
		private readonly getTerminalSettings: () =>
			Partial<TerminalSettings> | Promise<Partial<TerminalSettings>> = () => ({}),
	) {}

	async run(request: SubAgentRunRequest): Promise<SubAgentRunResult> {
		const workspaceRoot = request.sharedContext.workspaceRoot ?? process.cwd();
		const evidenceLedger = new EvidenceLedger(request);
		const codewizSettings = {
			...DEFAULT_CODEWIZ_SETTINGS,
			...(await this.getCodeWizSettings()),
		};
		const terminalSettings = {
			// 合并默认值用于兼容升级前持久化的旧配置，旧配置中没有 sandbox 字段。
			...DEFAULT_TERMINAL_SETTINGS,
			...(await this.getTerminalSettings()),
		};
		const prompt = [
			buildSubAgentPrompt(request, {
				maxContextChars: codewizSettings.maxContextChars,
				maxMessageChars: codewizSettings.maxMessageChars,
				maxReportChars: codewizSettings.maxReportChars,
			}),
			'The host enforces the attached output schema. Return only the structured result.',
			'Do not spawn or delegate to another sub-agent.',
			'Only cite evidence that appears in actual tool output or the shared input context.',
			'Before submitting, self-check that an ok result is non-empty and has verified evidence.',
			'Set evidence.snippet and meta.reason to null when they do not apply.',
			'Use 0 for tokens_used and steps_used if the CLI cannot measure them.',
		].join('\n\n');
		const reportFile = await createReportFilePath();
		const schemaFile = path.join(path.dirname(reportFile), 'schema.json');
		try {
			await fs.writeFile(
				schemaFile,
				JSON.stringify({
					$schema: 'https://json-schema.org/draft/2020-12/schema',
					...SUB_AGENT_RESULT_SCHEMA,
				}),
				'utf8',
			);
			const args = buildTraeExecArgs(request.permissionMode, workspaceRoot, reportFile, schemaFile);
			const result = await runTraeCli(
				args,
				prompt,
				workspaceRoot,
				request.signal,
				Math.max(30_000, codewizSettings.defaultTimeoutMs || this.getTimeoutMs()),
				codewizSettings.maxOutputChars,
				{
					// OS 沙箱负责限制整个 trae-cli 进程树的写入和网络；CLI 自身的
					// `--sandbox read-only` 只在 plan 模式作为额外一层语义约束。
					enabled: terminalSettings.sandboxEnabled,
					requireIsolation: Boolean(terminalSettings.permissionMode),
					workspaceRoot,
					// 子代理需要调用远程模型，不能继承 terminal_execute 的默认离线策略。
					// 用户仍可在设置中单独关闭子代理网络，此时调用会被明确拒绝而不是静默裸跑。
					networkAccess: terminalSettings.subAgentNetworkAccess,
					// 结构化 schema 和最终报告位于该目录，必须加入可写白名单，
					// 否则子代理执行成功也无法把结果交还给宿主。
					tempRoot: path.dirname(reportFile),
				},
				(chunk) => {
					request.onChunk?.(chunk);
				},
			);
			const report = await readReport(reportFile, codewizSettings.maxReportChars);
			evidenceLedger.record(result.output);
			if (result.timedOut) {
				return failedSubAgentResult('TRAE CLI 子代理执行超时。');
			}
			if (result.exitCode !== 0) {
				return failedSubAgentResult(
					`TRAE CLI 子代理退出码为 ${result.exitCode}。${outputTail(result.output)}`,
				);
			}
			if (!report) {
				return failedSubAgentResult('TRAE CLI 子代理没有生成结构化结果。');
			}
			const structuredResult = parseSubAgentResultJson(report, {
				tokensUsed: 0,
				stepsUsed: 0,
			});
			return enforceEvidenceProvenance(structuredResult, evidenceLedger, workspaceRoot);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			request.onChunk?.(`TRAE CLI 子代理启动失败：${message}`);
			return failedSubAgentResult(`TRAE CLI 子代理执行失败：${message}`);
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
	schemaFile: string,
): string[] {
	const args = [
		'exec',
		'--ephemeral',
		'--json',
		'--color',
		'never',
		'--disallowed-tool',
		'sub_agent',
		'--disallowed-tool',
		'sub_agent_worker_main',
		'--disallowed-tool',
		'sub_agent_planner_trae',
	];
	if (mode === 'plan') {
		// 这是 trae-cli 自身的只读限制，和外层 Seatbelt/Bubblewrap 并行生效：
		// 前者约束 Agent 工具语义，后者约束最终落到操作系统的真实进程行为。
		args.push('--sandbox', 'read-only');
	}
	args.push(
		'--cd',
		workspaceRoot,
		'--output-schema',
		schemaFile,
		'--output-last-message',
		reportFile,
		'-',
	);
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
	maxOutputChars: number,
	sandbox: {
		enabled: boolean;
		requireIsolation?: boolean;
		workspaceRoot: string;
		networkAccess: 'allow' | 'deny';
		tempRoot: string;
	},
	onChunk: (chunk: string) => void,
): Promise<{ exitCode: number; timedOut: boolean; output: string }> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			resolve({ exitCode: 130, timedOut: false, output: '' });
			return;
		}

		// 不直接 spawn trae-cli。buildSandboxedLaunch 会把真实命令改写为：
		// - macOS: sandbox-exec -p <profile> trae-cli ...
		// - Linux: bwrap <mount/network policy> trae-cli ...
		// 启用沙箱但后端不存在时会在这里抛错，禁止静默回退到宿主权限。
		const launch = buildSandboxedLaunch(process.env.TRAE_CLI_PATH || 'trae-cli', args, sandbox);
		const child = spawn(launch.executable, launch.args, {
			cwd,
			env: {
				...buildSubAgentEnv(),
				// 把 CLI 自己创建的缓存、socket 和 lock 引导到已授权临时目录，
				// 避免它尝试写系统默认 TMPDIR 之外的路径而被沙箱拒绝。
				TMPDIR: sandbox.tempRoot,
			},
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
			if (output.length < maxOutputChars) {
				output += text.slice(0, maxOutputChars - output.length);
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

function outputTail(output: string): string {
	const tail = output.trim().split('\n').slice(-5).join('\n');
	return tail ? ` 输出尾部：${tail}` : '';
}
