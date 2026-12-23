export type TaskBackend = 'codex' | 'gemini' | 'traex' | 'pi';
export type ChatAssistant = TaskBackend | 'configured';
export type ExecutionRoute = 'auto' | 'self' | TaskBackend;

export const TASK_BACKEND_LABEL: Record<TaskBackend, string> = {
	codex: 'Codex',
	gemini: 'Gemini',
	traex: 'TraeX',
	pi: 'Pi',
};

export function isTaskBackend(value: unknown): value is TaskBackend {
	return value === 'codex' || value === 'gemini' || value === 'traex' || value === 'pi';
}

export type DiscussionRounds = 2 | 3 | 5 | 'continuous';

export function resolveDiscussionRounds(value: unknown): DiscussionRounds {
	return value === 2 || value === 5 || value === 'continuous' ? value : 3;
}

export type ChatParticipant = { agent: ChatAssistant; model: string };

export function normalizeChatParticipants(input: unknown): ChatParticipant[] {
	if (!Array.isArray(input)) return [];
	const participants = new Map<ChatAssistant, ChatParticipant>();
	for (const entry of input) {
		if (!entry || (!isTaskBackend(entry.agent) && entry.agent !== 'configured')) continue;
		if (participants.has(entry.agent)) continue;
		participants.set(entry.agent, {
			agent: entry.agent,
			model: typeof entry.model === 'string' ? entry.model : '',
		});
	}
	return [...participants.values()];
}

export type AgentModelOption = { value: string; label: string; isDefault?: boolean };
export type AgentModelCatalogs = Partial<Record<ChatAssistant, AgentModelOption[]>>;
export type AgentDefaults = {
	assistant: ChatAssistant;
	execution: ExecutionRoute;
	models: Partial<Record<ChatAssistant, string>>;
};

export const DEFAULT_AGENT_ROUTING: AgentDefaults = {
	assistant: 'gemini',
	execution: 'auto',
	models: {},
};

export function agentModelOptions(
	catalog: AgentModelCatalogs,
	agent: ChatAssistant,
	selected?: string,
) {
	const options = catalog[agent] ?? [];
	const recommended = options.find((item) => item.isDefault);
	return [
		{
			value: '',
			label:
				agent === 'codex' || agent === 'traex' || agent === 'pi'
					? recommended
						? `推荐 · ${recommended.label}`
						: 'CLI 推荐'
					: '接口默认',
		},
		...options,
		...(selected && !options.some((item) => item.value === selected)
			? [{ value: selected, label: selected }]
			: []),
	];
}
