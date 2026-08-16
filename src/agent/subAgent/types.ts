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
	recursionDepth?: number;
};

export type SubAgentStatus = 'ok' | 'partial' | 'failed';

export type SubAgentEvidence = {
	type: 'file' | 'url' | 'log';
	ref: string;
	snippet?: string;
};

export interface SubAgentResult<T> {
	status: SubAgentStatus;
	result: T | null;
	evidence: SubAgentEvidence[];
	meta: {
		confidence: number;
		tokens_used: number;
		steps_used: number;
		reason?: string;
	};
}

export type SubAgentReport = {
	summary: string;
	findings: string[];
	decisions: string[];
	next_steps: string[];
};

export type SubAgentRunResult = SubAgentResult<SubAgentReport>;

export interface SubAgentProvider {
	id: string;
	label: string;
	run(request: SubAgentRunRequest): Promise<SubAgentRunResult>;
}
