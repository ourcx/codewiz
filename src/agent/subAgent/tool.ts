import { defineAgentTool } from '../tool.js';
import { failedSubAgentResult } from './contract.js';
import type { SubAgentPermissionMode, SubAgentProvider, SubAgentSharedContext } from './types.js';

type SubAgentToolArgs = Record<string, unknown> & {
	task: string;
	focusFiles?: string[];
	permissionMode?: SubAgentPermissionMode;
};

/**
 * 创建子代理工具
 * @param provider 子代理提供器
 * @param getSharedContext 获取子代理共享上下文的函数
 * @description 创建子代理工具，用于委托任务给本地子代理。
 */
export function makeSubAgentTool(
	name: string,
	description: string,
	provider: SubAgentProvider,
	getSharedContext: () => SubAgentSharedContext,
) {
	return defineAgentTool<SubAgentToolArgs>({
		name,
		description:
			description +
			'Delegate a broad or focused repository analysis task to a local sub-agent. The result always follows the SubAgentResult contract with status, result, evidence, and meta.',
		inputSchema: {
			type: 'object',
			properties: {
				task: {
					type: 'string',
					description: 'Focused task for the sub-agent. Do not include secrets.',
				},
				focusFiles: {
					type: 'array',
					items: { type: 'string' },
					description: 'Optional file paths the sub-agent should prioritize.',
				},
				permissionMode: {
					type: 'string',
					enum: ['plan', 'default'],
					description:
						'plan runs the sub-agent in a read-only planning mode. default uses the provider default after codeWiz approval.',
				},
			},
			required: ['task'],
		},
		category: 'sub_agent',
		sideEffect: 'destructive',
		approval: 'always',
		streaming: true,
		handler: async ({ task, focusFiles, permissionMode }, ctx) => {
			const parentDepth =
				typeof ctx.metadata?.subAgentDepth === 'number' ? ctx.metadata.subAgentDepth : 0;
			const recursionDepth = parentDepth + 1;
			if (recursionDepth > 1) {
				return failedSubAgentResult('sub-agent recursion depth limit exceeded');
			}
			const trimmedTask = typeof task === 'string' ? task.trim() : '';
			if (!trimmedTask) {
				return failedSubAgentResult('task 不能为空');
			}

			return provider.run({
				task: trimmedTask,
				focusFiles: normalizeFocusFiles(focusFiles),
				permissionMode: permissionMode === 'default' ? 'default' : 'plan',
				sharedContext: getSharedContext(),
				signal: ctx.signal,
				onChunk: ctx.stream,
				model: ctx.model,
				recursionDepth,
			});
		},
	});
}
/**
 * 归一化关注文件路径
 * @param files 关注文件路径数组
 * @returns 归一化后的关注文件路径数组
 * @description 归一化关注文件路径，确保每个路径都是一个非空字符串，最多 10 个路径。
 */
function normalizeFocusFiles(files: string[] | undefined): string[] {
	if (!Array.isArray(files)) {
		return [];
	}
	return files
		.filter((file): file is string => typeof file === 'string')
		.map((file) => file.trim())
		.filter(Boolean)
		.slice(0, 10);
}
