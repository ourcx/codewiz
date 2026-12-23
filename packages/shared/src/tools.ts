export type ToolCategory =
	| 'builtin'
	| 'skill'
	| 'rag'
	| 'terminal'
	| 'mcp'
	| 'sub_agent'
	| 'task'
	| 'swarm'
	| 'browser'
	| 'computer'
	| 'skydive';

export type ToolSideEffect = 'none' | 'read' | 'write' | 'destructive';

export type ToolApprovalPolicy = 'never' | 'once' | 'always';

export type ToolArtifactKind = 'image' | 'dom_snapshot' | 'diff' | 'log' | 'file' | 'json';

export interface ToolArtifact {
	id: string;
	kind: ToolArtifactKind;
	label: string;
	mimeType: string;
	path: string;
	bytes: number;
	sha256: string;
	width?: number;
	height?: number;
	previewText?: string;
	previewDataUrl?: string;
	createdAt: number;
}

export type UnifiedToolResultView =
	| {
			type: 'text';
			text: string;
	  }
	| {
			type: 'terminal';
			command: string;
			cwd: string;
			exitCode: number;
			timedOut: boolean;
			truncated: boolean;
	  }
	| {
			type: 'json';
			json: string;
	  }
	| {
			type: 'image';
			artifactId: string;
			mimeType: string;
			url?: string;
			dataUrl?: string;
			width?: number;
			height?: number;
			caption?: string;
	  }
	| {
			type: 'browser_snapshot';
			url: string;
			title: string;
			artifactId?: string;
			elementsCount: number;
			excerpt: string;
	  }
	| {
			type: 'diff';
			summary: string;
			changedFiles: string[];
			diffExcerpt: string;
			truncated: boolean;
	  };

export type ToolPackStatus = 'ready' | 'degraded' | 'unavailable' | 'disabled';

export interface ToolPackHealth {
	id: string;
	label: string;
	status: ToolPackStatus;
	toolCount: number;
	reason?: string;
	checkedAt: number;
}

export interface ToolPackMetadata {
	id: string;
	label: string;
	description: string;
	category: ToolCategory;
	tools: Array<{
		name: string;
		description?: string;
		sideEffect: ToolSideEffect;
	}>;
}
