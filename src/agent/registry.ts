import type { LLMTool } from '../chat/basics/tool.js';

import type { AnyAgentTool } from './tool.js';
import { toLlmTool } from './tool.js';

// ToolProvider 代表一个“工具来源”。
// 比如后续的 terminal/rag/mcp/skill 都可以各自实现一个 provider，再统一挂进 registry。
export interface ToolProvider {
	list(): Promise<AnyAgentTool[]> | AnyAgentTool[];
}

export interface RegisterToolOptions {
	override?: boolean;
}

// ToolRegistry 是 agent 工具层的统一入口。
// 原理：
// - register/resolve 负责处理“内部真实工具”
// - toolsFor 负责导出“给 LLM 看的 schema”
// 这样模型看到的是精简版，运行时拿到的是带 handler 的完整版。
export class ToolRegistry {
	private readonly tools = new Map<string, AnyAgentTool>();
	private readonly providers = new Set<ToolProvider>();

	register(tool: AnyAgentTool, options: RegisterToolOptions = {}) {
		if (this.tools.has(tool.name) && !options.override) {
			throw new Error(`duplicate tool: ${tool.name}`);
		}
		this.tools.set(tool.name, tool);
	}

	addProvider(provider: ToolProvider) {
		this.providers.add(provider);
	}

	// 动态 provider 可以在这里统一刷新，例如后续 MCP 连接变化后重新发现工具。
	async reloadFromProviders() {
		for (const provider of this.providers) {
			const tools = await provider.list();
			for (const tool of tools) {
				this.tools.set(tool.name, tool);
			}
		}
	}

	resolve(name: string): AnyAgentTool | undefined {
		return this.tools.get(name);
	}

	all(): AnyAgentTool[] {
		return [...this.tools.values()];
	}

	// 这一层专门负责把内部 AgentTool 转成发给 LLM 的最小 schema。
	toolsFor(filter?: (tool: AnyAgentTool) => boolean): LLMTool[] {
		return this.all()
			.filter(filter ?? (() => true))
			.map(toLlmTool);
	}
}
