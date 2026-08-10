export type SubAgentPermissionMode = 'plan' | 'default';

export type SubAgentSharedContext = {
	workspaceRoot?: string;
	editorContext?: {
		title: string;
		fileName: string;
		language: string;
		content: string;
	};
	recentMessages?: Array<{
		role: 'user' | 'assistant';
		content: string;
	}>;
	model?: string;
};

export type SubAgentRunRequest = {
	task: string;
	focusFiles: string[];
	permissionMode: SubAgentPermissionMode;
	sharedContext: SubAgentSharedContext;
	signal: AbortSignal;
	onChunk?: (chunk: string) => void;
	model?: string;
};

export type SubAgentRunResult = {
	ok: boolean;
	exitCode?: number;
	timedOut?: boolean;
	permissionMode: SubAgentPermissionMode;
	sandboxMode?: string;
	workspaceRoot?: string;
	report: string;
};

export interface SubAgentProvider {
	id: string;
	label: string;
	run(request: SubAgentRunRequest): Promise<SubAgentRunResult>;
}
