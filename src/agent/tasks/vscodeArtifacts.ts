import * as vscode from 'vscode';
import { WorkspaceFileSandbox } from '../sandbox/workspaceFiles.js';
import type { SidebarTaskService } from './serviceClient.js';

type ArtifactSource = Pick<SidebarTaskService, 'getTask' | 'readTaskDiff' | 'readVerification'>;

function getTaskArtifact(source: ArtifactSource, taskId: string, filePath: string) {
	const task = source.getTask(taskId);
	const artifact = task?.artifacts.changedFiles.find((file) => file.path === filePath);
	if (!task || !artifact) throw new Error('找不到这个任务的文件产物。');
	return { task, artifact };
}

export async function openTaskDiffDocument(
	source: ArtifactSource,
	taskId: string,
	filePath?: string,
) {
	if (filePath !== undefined) getTaskArtifact(source, taskId, filePath);
	const result = await source.readTaskDiff(taskId, filePath, 0, 30_000);
	const content = result.diff.trim()
		? result.diff + (result.truncated ? '\n# 差异已截断\n' : '')
		: `# 任务 ${taskId} 暂无可展示的 unified diff\n# 变更文件：${result.changedFiles.map((file) => file.path).join(', ') || '无'}`;
	const doc = await vscode.workspace.openTextDocument({ language: 'diff', content });
	await vscode.window.showTextDocument(doc, { preview: true });
}

export async function openTaskArtifactFile(
	source: ArtifactSource,
	taskId: string,
	filePath: string,
) {
	const { task, artifact } = getTaskArtifact(source, taskId, filePath);
	if (artifact.status === 'deleted') throw new Error('这个文件已删除，可以查看差异。');
	const sandbox = await WorkspaceFileSandbox.create(task.workspaceRoot);
	const resolvedPath = await sandbox.resolveReadPath(artifact.path);
	await vscode.window.showTextDocument(vscode.Uri.file(resolvedPath), { preview: true });
}

export async function openTaskVerification(
	source: ArtifactSource,
	taskId: string,
	verificationId: string,
) {
	const result = await source.readVerification(taskId, verificationId);
	const entry = result.verifications.find((item) => item.id === verificationId);
	if (!entry) throw new Error('找不到这条验证记录。');
	const content = [
		entry.command,
		`状态 ${entry.status} · 退出码 ${entry.exitCode ?? '无'}`,
		'',
		entry.outputExcerpt || '暂无输出',
		...(entry.truncated ? ['', '输出已截断。'] : []),
	].join('\n');
	const doc = await vscode.workspace.openTextDocument({ language: 'log', content });
	await vscode.window.showTextDocument(doc, { preview: true });
}
