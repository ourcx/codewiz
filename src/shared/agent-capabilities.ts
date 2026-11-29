import type { TaskBackend } from './agent-routing.js';

export type CapabilityKind = 'skill' | 'mcp' | 'plugin' | 'command' | 'agent' | 'instruction';

export interface AgentResource {
	kind: CapabilityKind;
	name: string;
	scope?: string;
	path?: string;
	enabled?: boolean;
	transport?: 'stdio' | 'http' | 'sse';
}

export interface AgentCapabilityInventory {
	agent: TaskBackend;
	mode: 'native' | 'local';
	settings: Array<{ label: string; value: string }>;
	resources: AgentResource[];
	notice?: string;
}

export interface CapabilityInventory {
	updatedAt: number;
	agents: AgentCapabilityInventory[];
}
