/**
 * Core ToolPack contracts compatible with CodeWiz's `src/agent/tool.ts` and `ToolRegistry`.
 */

/** Minimal JSON Schema definition compatible with `src/chat/basics/tool.ts`. */
export interface JSONSchema {
	type?: string;
	description?: string;
	properties?: Record<string, JSONSchema>;
	items?: JSONSchema;
	required?: string[];
	enum?: unknown[];
	default?: unknown;
	minimum?: number;
	maximum?: number;
	[key: string]: unknown;
}

/** Provider-agnostic LLM function tool schema compatible with `src/chat/basics/tool.ts`. */
export interface LLMTool {
	type: 'function';
	name: string;
	description?: string;
	strict?: boolean;
	inputSchema: JSONSchema;
}

/** Extended tool categories covering builtin, browser, computer, skydive, and remote tools. */
export type AgentToolCategory =
	| 'builtin'
	| 'skill'
	| 'rag'
	| 'terminal'
	| 'mcp'
	| 'sub_agent'
	| 'task'
	| 'browser'
	| 'computer'
	| 'skydive'
	| 'remote';

export type AgentToolSideEffect = 'none' | 'read' | 'write' | 'destructive';

export type AgentToolApproval = 'never' | 'once' | 'always';

export type ToolArtifactKind =
	'image' | 'dom_snapshot' | 'text' | 'json' | 'binary' | 'video_frame';

/**
 * Persisted tool artifact metadata returned to the LLM / UI so large screenshots
 * or DOM snapshots stay on disk instead of bloating context windows.
 */
export interface ToolArtifact {
	id: string;
	kind: ToolArtifactKind;
	mimeType: string;
	path: string;
	sizeBytes: number;
	sha256: string;
	createdAt: number;
	label?: string;
	width?: number;
	height?: number;
	logicalWidth?: number;
	logicalHeight?: number;
	scaleFactor?: number;
	/** Optional lightweight inline preview when size is below configured threshold. */
	previewBase64?: string;
	previewMimeType?: string;
	previewText?: string;
	metadata?: Record<string, unknown>;
}

/** Structured presentation hint aligned with CodeWiz UI ToolResultView. */
export type ToolResultView =
	| { type: 'text'; text: string }
	| { type: 'json'; data: unknown }
	| { type: 'image'; artifact: ToolArtifact; caption?: string }
	| {
			type: 'browser_snapshot';
			url: string;
			title: string;
			summary: string;
			elementCount: number;
			artifact?: ToolArtifact;
			screenshot?: ToolArtifact;
	  };

export interface SaveArtifactInput {
	kind: ToolArtifactKind;
	mimeType: string;
	data: Buffer | Uint8Array | string;
	extension?: string;
	label?: string;
	width?: number;
	height?: number;
	logicalWidth?: number;
	logicalHeight?: number;
	scaleFactor?: number;
	/** Include lightweight preview if payload fits within store threshold. */
	includePreview?: boolean;
	metadata?: Record<string, unknown>;
}

export interface ArtifactCleanupOptions {
	maxAgeMs?: number;
	maxFiles?: number;
	maxTotalBytes?: number;
}

export interface ArtifactCleanupResult {
	removedIds: string[];
	removedBytes: number;
	remainingFiles: number;
	remainingBytes: number;
}

export interface ArtifactStore {
	readonly artifactsDir: string;
	save(input: SaveArtifactInput): Promise<ToolArtifact>;
	get(id: string): ToolArtifact | undefined;
	getBySha256(sha256: string): ToolArtifact | undefined;
	list(filter?: { kind?: ToolArtifactKind }): ToolArtifact[];
	readBuffer(id: string): Promise<Buffer | undefined>;
	delete(id: string): Promise<boolean>;
	cleanup(options?: ArtifactCleanupOptions): Promise<ArtifactCleanupResult>;
	dispose?(): Promise<void> | void;
}

/**
 * Runtime execution context injected into tool handlers.
 * Structurally compatible with `src/agent/tool.ts`'s `ToolCtx`.
 */
export interface ToolCtx {
	signal: AbortSignal;
	workspace?: unknown;
	stream?: (chunk: string) => void;
	model?: string;
	userId?: string;
	metadata?: Record<string, unknown>;
	artifactsDir?: string;
	artifactStore?: ArtifactStore;
	emitMedia?: (artifact: ToolArtifact) => void;
}

/**
 * Complete internal tool definition structurally compatible with `AgentTool` in `src/agent/tool.ts`.
 */
export interface AgentToolDefinition<
	A extends Record<string, unknown> = Record<string, unknown>,
	R = unknown,
> extends LLMTool {
	category: AgentToolCategory;
	sideEffect: AgentToolSideEffect;
	approval?: AgentToolApproval;
	streaming?: boolean;
	handler: (args: A, ctx: ToolCtx) => Promise<R> | AsyncIterable<R>;
}

export type AgentTool<
	A extends Record<string, unknown> = Record<string, unknown>,
	R = unknown,
> = AgentToolDefinition<A, R>;

export type AnyAgentTool = AgentToolDefinition<any, unknown>;

export interface ToolProvider {
	list(): Promise<AnyAgentTool[]> | AnyAgentTool[];
}

export interface ToolPackHealth {
	ok: boolean;
	status: 'ready' | 'degraded' | 'unavailable';
	message?: string;
	details?: Record<string, unknown>;
	checkedAt: number;
}

/**
 * Lifecycle-managed bundle of related agent tools (Browser / Computer / Skydive).
 */
export interface ToolPack extends ToolProvider {
	readonly id: string;
	readonly name?: string;
	init(): Promise<void> | void;
	dispose(): Promise<void> | void;
	healthCheck(): Promise<ToolPackHealth>;
	list(): Promise<AnyAgentTool[]> | AnyAgentTool[];
}

export function defineAgentTool<
	A extends Record<string, unknown> = Record<string, unknown>,
	R = unknown,
>(tool: {
	name: string;
	description?: string;
	strict?: boolean;
	inputSchema: JSONSchema;
	category: AgentToolCategory;
	sideEffect: AgentToolSideEffect;
	approval?: AgentToolApproval;
	streaming?: boolean;
	handler: (args: A, ctx: ToolCtx) => Promise<R> | AsyncIterable<R>;
}): AgentToolDefinition<A, R> {
	return {
		type: 'function',
		...tool,
	};
}

export function toLlmTool(tool: AnyAgentTool): LLMTool {
	return {
		type: 'function',
		name: tool.name,
		description: tool.description,
		strict: tool.strict,
		inputSchema: tool.inputSchema,
	};
}
