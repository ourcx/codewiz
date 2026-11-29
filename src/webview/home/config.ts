export type QuickAction = {
	id: string;
	title: string;
	description: string;
	prompt: string;
};

export type SelectOption = {
	value: string;
	label: string;
};

export const quickActions: QuickAction[] = [
	{
		id: 'explain',
		title: '解释当前改动',
		description: '读 diff，说明改了哪里、有什么影响。',
		prompt: '帮我解释当前工作区的改动。请先读实际 diff。',
	},
	{
		id: 'discuss',
		title: '一起讨论方案',
		description: '读相关代码，比较可行的做法。',
		prompt: '我想先讨论一个方案，暂时不改代码。问题是：',
	},
	{
		id: 'dispatch',
		title: '安排任务',
		description: '指定执行端，交接目标和验收条件。',
		prompt: '请实现以下任务。目标：',
	},
];
