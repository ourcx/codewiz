export type HeaderAction = {
	id: string;
	label: string;
	description: string;
};

export type QuickAction = {
	id: string;
	title: string;
	description: string;
};

export type SelectOption = {
	value: string;
	label: string;
};

export type ShortcutAction = {
	id: string;
	label: string;
};

export const headerActions: HeaderAction[] = [
	{
		id: 'new-chat',
		label: '创建新对话',
		description: '新建一个空白会话，开始新的任务上下文。',
	},
	{
		id: 'history',
		label: '对话历史',
		description: '查看之前的会话记录，快速回到正在处理的问题。',
	},
	{
		id: 'settings',
		label: '设置',
		description: '配置模型、工具行为和默认工作方式。',
	},
];

export const quickActions: QuickAction[] = [
	{
		id: 'create-mr',
		title: '创建 MR',
		description: '根据当前分支改动整理变更摘要、风险点和提测说明。',
	},
	{
		id: 'local-cr',
		title: '本地 CR 代码',
		description: '对当前文件或选中代码做评审，聚焦问题和改进建议。',
	},
	{
		id: 'create-lane',
		title: '创建泳道',
		description: '为新需求生成任务拆解、职责边界和协作节点。',
	},
];

export const modeOptions: SelectOption[] = [
	{ value: 'agent', label: 'Agent' },
	{ value: 'subagent', label: 'Subagent' },
];

export const modelOptions: SelectOption[] = [
	{ value: 'doubao-1.5-pro', label: 'Doubao 1.5 Pro' },
	{ value: 'doubao-1.5-thinking', label: 'Doubao 1.5 Thinking' },
	{ value: 'gpt-4.1', label: 'GPT-4.1' },
];

export const shortcutActions: ShortcutAction[] = [
	{ id: 'context', label: '添加上下文' },
	{ id: 'file', label: '添加文件' },
	{ id: 'image', label: '添加图片' },
	{ id: 'command', label: '快捷命令' },
];