import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { promisify } from 'node:util';

import type { TaskBaselineRef, TaskDiffFileEntry, TaskVerificationRecord } from './types.js';

import { captureWorktree } from '../checkpoint/workspaceCheckpoint.js';

const execFileAsync = promisify(execFile);
const MAX_GIT_OUTPUT_BYTES = 8 * 1024 * 1024;

interface GitExecResult {
	ok: boolean;
	stdout: string;
	stderr: string;
}

async function runGit(cwd: string, args: string[]): Promise<GitExecResult> {
	try {
		const { stdout, stderr } = await execFileAsync('git', args, {
			cwd,
			maxBuffer: MAX_GIT_OUTPUT_BYTES,
			windowsHide: true,
		});
		return { ok: true, stdout, stderr };
	} catch (error) {
		const err = error as { stdout?: string; stderr?: string; message?: string };
		return {
			ok: false,
			stdout: err.stdout ?? '',
			stderr: err.stderr ?? err.message ?? '',
		};
	}
}

interface ParsedStatusEntry {
	path: string;
	status: TaskDiffFileEntry['status'];
}

function parsePorcelainStatus(stdout: string): ParsedStatusEntry[] {
	const entries: ParsedStatusEntry[] = [];
	for (const rawLine of stdout.split('\0')) {
		if (!rawLine || rawLine.length < 4) {
			continue;
		}
		const code = rawLine.slice(0, 2);
		const filePath = rawLine.slice(3);
		if (!filePath) {
			continue;
		}
		let status: TaskDiffFileEntry['status'] = 'modified';
		if (code === '??') {
			status = 'untracked';
		} else if (code.includes('A')) {
			status = 'added';
		} else if (code.includes('D')) {
			status = 'deleted';
		} else if (code.includes('R')) {
			status = 'renamed';
		}
		entries.push({ path: filePath, status });
	}
	return entries;
}

export async function captureTaskBaseline(workspaceRoot: string): Promise<TaskBaselineRef> {
	const capturedAt = Date.now();
	const inside = await runGit(workspaceRoot, ['rev-parse', '--is-inside-work-tree']);
	if (!inside.ok || inside.stdout.trim() !== 'true') {
		return {
			backend: 'none',
			capturedAt,
			preExistingDirtyFiles: [],
			warning: '当前工作区不是 Git 仓库，无法采集完整 Git 基线；差异证据将仅依赖执行端回报。',
		};
	}

	const headResult = await runGit(workspaceRoot, ['rev-parse', 'HEAD']);
	const statusResult = await runGit(workspaceRoot, [
		'status',
		'--porcelain=v1',
		'-z',
		'--no-renames',
		'-uall',
	]);
	const entries = statusResult.ok ? parsePorcelainStatus(statusResult.stdout) : [];
	const preExistingDirtyFiles = entries.map((e) => e.path);

	const worktreeTree = await captureWorktree(workspaceRoot).catch(() => undefined);
	return {
		backend: 'git',
		worktreeTree,
		warning: worktreeTree ? undefined : '无法记录任务前工作树，差异仅使用执行器报告。',
		capturedAt,
		headCommit: headResult.ok ? headResult.stdout.trim() : undefined,
		preExistingDirtyFiles,
	};
}

export interface CollectedTaskDiff {
	changedFiles: TaskDiffFileEntry[];
	diffText: string;
	unverifiedNotes: string[];
}

function normalizeRelPath(workspaceRoot: string, rawPath: string): string {
	const normalized = path.isAbsolute(rawPath) ? path.relative(workspaceRoot, rawPath) : rawPath;
	return normalized.replace(/\\/g, '/').replace(/^\.\//, '');
}

export async function collectTaskDiff(options: {
	workspaceRoot: string;
	baseline?: TaskBaselineRef;
	touchedFiles: string[];
	executorDiff?: string;
}): Promise<CollectedTaskDiff> {
	const { workspaceRoot, baseline, touchedFiles, executorDiff } = options;
	const touchedSet = new Set(touchedFiles.map((file) => normalizeRelPath(workspaceRoot, file)));
	const preExistingSet = new Set(baseline?.preExistingDirtyFiles ?? []);
	const unverifiedNotes: string[] = [];

	if (!baseline || baseline.backend !== 'git') {
		unverifiedNotes.push(
			baseline?.warning ??
				'缺少 Git 基线快照，仅展示执行端报告的差异，无法排除任务期间的外部编辑。',
		);
		const changedFiles: TaskDiffFileEntry[] = [...touchedSet].map((relPath) => ({
			path: relPath,
			status: 'modified',
			attribution: 'unverified',
			touchedByExecutor: true,
			preExistingDirty: false,
		}));
		return {
			changedFiles,
			diffText: executorDiff ?? '',
			unverifiedNotes,
		};
	}

	const finalTree = baseline.worktreeTree
		? await captureWorktree(workspaceRoot).catch(() => undefined)
		: undefined;
	const trees = baseline.worktreeTree && finalTree ? [baseline.worktreeTree, finalTree] : undefined;
	const changes = trees
		? await runGit(workspaceRoot, [
				'diff',
				'--name-status',
				'-z',
				'--no-renames',
				...trees,
				'--',
				'.',
			])
		: undefined;
	const patch = trees
		? await runGit(workspaceRoot, ['diff', '--no-ext-diff', '--no-renames', ...trees, '--', '.'])
		: undefined;
	if (!changes?.ok || !patch?.ok) {
		return {
			changedFiles: [...touchedSet].map((file) => ({
				path: file,
				status: 'modified',
				attribution: 'unverified',
				touchedByExecutor: true,
				preExistingDirty: preExistingSet.has(file),
			})),
			diffText: executorDiff ?? '',
			unverifiedNotes: ['任务前后工作树无法完整比较，差异仅使用执行器报告。'],
		};
	}

	const changedFiles: TaskDiffFileEntry[] = [];
	const fields = changes.stdout.split('\0');
	for (let index = 0; index + 1 < fields.length; index += 2) {
		const [code, file] = fields.slice(index, index + 2);
		const touchedByExecutor = touchedSet.has(file);
		const preExistingDirty = preExistingSet.has(file);
		changedFiles.push({
			path: file,
			status: code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified',
			attribution:
				touchedByExecutor && preExistingDirty
					? 'mixed_with_preexisting'
					: touchedByExecutor
						? 'task'
						: 'mixed_with_external',
			touchedByExecutor,
			preExistingDirty,
		});
	}
	if (changedFiles.some((file) => file.touchedByExecutor)) {
		unverifiedNotes.push('差异基于任务前后工作树。执行器触及的文件也可能包含任务期间手动编辑。');
	}

	if (changedFiles.some((file) => file.attribution === 'mixed_with_preexisting')) {
		unverifiedNotes.push(
			'部分文件在任务开始前已有未提交改动，差异以这些文件在任务开始时的内容为基准。',
		);
	}
	if (changedFiles.some((file) => file.attribution === 'mixed_with_external')) {
		unverifiedNotes.push(
			'检测到执行端未显式触达的文件发生变化，可能包含任务运行期间的外部或手动编辑。',
		);
	}

	return {
		changedFiles,
		diffText: patch.stdout,
		unverifiedNotes,
	};
}

const VERIFICATION_CLAIM_PATTERN =
	/(?:测试通过|已通过测试|单测通过|all tests? passed|tests? passed|build succeeded|验证通过|编译通过)/i;

/**
 * 核对执行端陈述与真实验证命令记录：
 * 如果 Codex 最后一句声称“测试通过”，但没有真实命令记录，显式加入未核实提示。
 */
export function buildVerificationNotes(
	verifications: TaskVerificationRecord[],
	executorStatement?: string,
): string[] {
	const notes: string[] = [];
	if (verifications.length === 0) {
		if (executorStatement && VERIFICATION_CLAIM_PATTERN.test(executorStatement)) {
			notes.push(
				'未找到真实命令执行记录；执行端文本中提到“测试/验证通过”仅视为执行端陈述，验证状态保留为未核实。',
			);
		} else {
			notes.push('未找到测试或验证命令运行记录。');
		}
		return notes;
	}

	const failed = verifications.filter((item) => item.status === 'failed');
	if (failed.length > 0) {
		notes.push(
			`共有 ${failed.length} 条命令执行失败（最新：${failed[failed.length - 1].command}）。`,
		);
	}
	return notes;
}

/**
 * 只读查询当前工作区的差异（无 taskId 场景，如用户问“我自己刚刚改了什么”）。
 */
export async function readCurrentWorkspaceDiff(
	workspaceRoot: string,
	filePath?: string,
): Promise<{
	scope: 'current_workspace';
	isGitRepo: boolean;
	changedFiles: Array<{ path: string; status: TaskDiffFileEntry['status'] }>;
	diff: string;
	warning?: string;
}> {
	const inside = await runGit(workspaceRoot, ['rev-parse', '--is-inside-work-tree']);
	if (!inside.ok || inside.stdout.trim() !== 'true') {
		return {
			scope: 'current_workspace',
			isGitRepo: false,
			changedFiles: [],
			diff: '',
			warning: '当前工作区不是 Git 仓库，无法读取工作区差异。',
		};
	}

	const statusResult = await runGit(workspaceRoot, [
		'status',
		'--porcelain=v1',
		'-z',
		'--no-renames',
		'-uall',
	]);
	const changedFiles = statusResult.ok ? parsePorcelainStatus(statusResult.stdout) : [];
	const diffArgs = filePath ? ['diff', 'HEAD', '--', filePath] : ['diff', 'HEAD', '--'];
	const diffResult = await runGit(workspaceRoot, diffArgs);
	const fallbackDiff =
		diffResult.ok && diffResult.stdout.trim()
			? diffResult.stdout
			: (await runGit(workspaceRoot, filePath ? ['diff', '--', filePath] : ['diff', '--'])).stdout;

	return {
		scope: 'current_workspace',
		isGitRepo: true,
		changedFiles,
		diff: fallbackDiff,
	};
}

/**
 * 按文件路径过滤 unified diff，并支持分页截断。
 */
export function sliceDiffForRead(
	fullDiff: string,
	filePath?: string,
	offset = 0,
	limit = 12_000,
): { content: string; totalChars: number; nextOffset: number | null; truncated: boolean } {
	let target = fullDiff;
	if (filePath && fullDiff) {
		const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
		const sections = fullDiff.split(/(?=^diff --git )/m);
		const matched = sections.filter(
			(section) =>
				section.includes(`a/${normalized}`) ||
				section.includes(`b/${normalized}`) ||
				section.includes(`+++ b/${normalized}`),
		);
		target = matched.join('');
	}

	const safeOffset = Math.max(0, offset);
	const safeLimit = Math.max(500, Math.min(limit, 30_000));
	const totalChars = target.length;
	const content = target.slice(safeOffset, safeOffset + safeLimit);
	const nextOffset = safeOffset + content.length < totalChars ? safeOffset + content.length : null;
	return {
		content,
		totalChars,
		nextOffset,
		truncated: nextOffset !== null,
	};
}
