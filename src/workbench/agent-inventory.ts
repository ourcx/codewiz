import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type {
	AgentCapabilityInventory,
	AgentResource,
	CapabilityInventory,
} from '../shared/agent-capabilities.js';
import { CodexAppServerClient } from '../agent/executors/codex/client.js';
import { nativeAgentBinary } from '../agent/executors/codex/models.js';
import { PiTaskExecutor, piAgentBinary } from '../agent/executors/pi.js';
import { asRecord, asString } from '../agent/executors/codex/protocol.js';

type NativeAgent = 'codex' | 'traex';
type LocalRoot = { dir: string; scope: string };

const scalar = (label: string, value: unknown) =>
	typeof value === 'string' && value.trim() ? [{ label, value: value.trim().slice(0, 120) }] : [];

function mcpEntries(value: unknown, scope?: string): AgentResource[] {
	return Object.entries(asRecord(value) ?? {}).flatMap(([name, value]) => {
		const settings = asRecord(value);
		if (!settings) return [];
		const transport = asRecord(settings.transport) ?? settings;
		return [
			{
				kind: 'mcp' as const,
				name,
				scope,
				enabled: typeof settings.enabled === 'boolean' ? settings.enabled : undefined,
				transport:
					typeof transport.command === 'string'
						? ('stdio' as const)
						: typeof transport.httpUrl === 'string'
							? ('http' as const)
							: typeof transport.url === 'string'
								? scope
									? ('sse' as const)
									: ('http' as const)
								: undefined,
			},
		];
	});
}

async function exists(file: string) {
	return (await stat(file).catch(() => undefined))?.isFile() ?? false;
}

async function listFiles(
	roots: LocalRoot[],
	kind: 'skill' | 'command',
	disabled = new Set<string>(),
	allDisabled = false,
): Promise<AgentResource[]> {
	async function scan(dir: string, scope: string, namespace = ''): Promise<AgentResource[]> {
		const children = await readdir(dir, { withFileTypes: true }).catch(() => []);
		const entries = await Promise.all(
			children.map(async (entry): Promise<AgentResource[]> => {
				if (entry.name.startsWith('.')) return [];
				const candidate = path.join(dir, entry.name);
				if (kind === 'skill' && (await exists(path.join(candidate, 'SKILL.md')))) {
					return [
						{
							kind,
							name: entry.name,
							path: path.join(candidate, 'SKILL.md'),
							scope,
							enabled: allDisabled || disabled.has(entry.name) ? false : undefined,
						},
					];
				}
				if (kind === 'command') {
					if (entry.isDirectory()) return scan(candidate, scope, namespace + entry.name + ':');
					if (entry.name.endsWith('.toml') && (entry.isFile() || (await exists(candidate)))) {
						return [
							{ kind, name: '/' + namespace + entry.name.slice(0, -5), path: candidate, scope },
						];
					}
				}
				return [];
			}),
		);
		return entries.flat();
	}

	const batches = await Promise.all(roots.map(({ dir, scope }) => scan(dir, scope)));
	const entries = new Map<string, AgentResource>();
	for (const entry of batches.flat()) entries.set(entry.name, entry);
	return [...entries.values()];
}

async function instructionFiles(files: LocalRoot[]): Promise<AgentResource[]> {
	const result = await Promise.all(
		files.map(async ({ dir, scope }): Promise<AgentResource | undefined> =>
			(await exists(dir))
				? { kind: 'instruction', name: path.basename(dir), path: dir, scope }
				: undefined,
		),
	);
	return result.filter((entry): entry is AgentResource => Boolean(entry));
}

function mergeObjects(base: unknown, overrides: unknown) {
	return { ...asRecord(base), ...asRecord(overrides) };
}

async function readSettings(file: string) {
	try {
		const raw = await readFile(file, 'utf8');
		// JSONC 的注释只在字符串外移除，避免破坏 URL 或字符串里的逗号。
		return asRecord(
			JSON.parse(
				raw.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|,(?=\s*[}\]])/g, (token) =>
					token.startsWith('"') ? token : '',
				),
			),
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
}

async function geminiExtensions(directory: string): Promise<AgentResource[]> {
	const children = await readdir(directory).catch(() => []);
	const extensions = await Promise.all(
		children
			.filter((name) => !name.startsWith('.'))
			.map(async (name) => {
				const manifest = path.join(directory, name, 'gemini-extension.json');
				return (await exists(manifest))
					? [{ kind: 'plugin' as const, name, path: manifest, scope: '用户' }]
					: [];
			}),
	);
	return extensions.flat();
}

async function scanGemini(
	cwd: string,
	api: { model: string; configured: boolean },
	home: string,
): Promise<AgentCapabilityInventory> {
	const user = path.join(home, '.gemini');
	const local = path.join(cwd, '.gemini');
	const result = await Promise.allSettled([
		readSettings(path.join(user, 'settings.json')),
		readSettings(path.join(local, 'settings.json')),
	]);
	const [userSettings, localSettings] = result.map((item) =>
		item.status === 'fulfilled' ? item.value : undefined,
	);
	const skills = mergeObjects(userSettings?.skills, localSettings?.skills);
	const disabled = new Set(
		Array.isArray(skills.disabled)
			? skills.disabled.filter((value): value is string => typeof value === 'string')
			: [],
	);
	const servers = new Map<string, AgentResource>();
	const mcp = mergeObjects(userSettings?.mcp, localSettings?.mcp);
	const excluded = new Set(Array.isArray(mcp.excluded) ? mcp.excluded : []);
	for (const entry of [
		...mcpEntries(userSettings?.mcpServers, '用户'),
		...mcpEntries(localSettings?.mcpServers, '工作区'),
	]) {
		const source = entry.scope === '用户' ? user : local;
		servers.set(entry.name, {
			...entry,
			path: path.join(source, 'settings.json'),
			enabled: excluded.has(entry.name) ? false : entry.enabled,
		});
	}
	const [skillFiles, commands, instructions, extensions] = await Promise.all([
		listFiles(
			[
				{ dir: path.join(home, '.agents', 'skills'), scope: '用户 · 共享' },
				{ dir: path.join(user, 'skills'), scope: '用户' },
				{ dir: path.join(cwd, '.agents', 'skills'), scope: '工作区 · 共享' },
				{ dir: path.join(local, 'skills'), scope: '工作区' },
			],
			'skill',
			disabled,
			skills.enabled === false,
		),
		listFiles(
			[
				{ dir: path.join(user, 'commands'), scope: '用户' },
				{ dir: path.join(local, 'commands'), scope: '工作区' },
			],
			'command',
		),
		instructionFiles([
			{ dir: path.join(user, 'GEMINI.md'), scope: '用户' },
			{ dir: path.join(cwd, 'GEMINI.md'), scope: '工作区' },
		]),
		geminiExtensions(path.join(user, 'extensions')),
	]);
	return {
		agent: 'gemini',
		mode: 'local',
		settings: [
			...scalar('CodeWiz API 模型', api.model),
			...scalar('Gemini CLI 模型', mergeObjects(userSettings?.model, localSettings?.model).name),
			{ label: 'CodeWiz API 密钥', value: api.configured ? '已配置' : '未配置' },
		],
		resources: [...skillFiles, ...servers.values(), ...commands, ...instructions, ...extensions],
		notice: result.some((item) => item.status === 'rejected')
			? '部分 Gemini CLI 配置无法读取；CodeWiz 当前通过 Gemini API 调用。'
			: '这些是本机 Gemini CLI 的资源。CodeWiz 当前通过 Gemini API 调用，CLI 配置和资源由 Gemini CLI 加载。',
	};
}

async function traeProfiles(roots: LocalRoot[]): Promise<AgentResource[]> {
	const results = await Promise.all(
		roots.map(async ({ dir, scope }) => {
			const files = await readdir(dir, { withFileTypes: true }).catch(() => []);
			return files
				.filter((file) => file.isFile() && file.name.endsWith('.md') && !file.name.startsWith('.'))
				.map(({ name }) => ({
					kind: 'agent' as const,
					name: name.slice(0, -3),
					path: path.join(dir, name),
					scope,
				}));
		}),
	);
	return results.flat();
}

function nativeSkills(value: unknown): AgentResource[] {
	const entries = asRecord(value)?.data;
	if (!Array.isArray(entries)) return [];
	return entries.flatMap((entry) => {
		const skills = asRecord(entry)?.skills;
		if (!Array.isArray(skills)) return [];
		return skills.flatMap((entry) => {
			const skill = asRecord(entry);
			const name = asString(skill?.name);
			if (!name) return [];
			const scope = asString(skill?.scope);
			const scopes: Record<string, string> = {
				user: '用户',
				repo: '工作区',
				system: '内置',
				admin: '管理员',
			};
			return [
				{
					kind: 'skill' as const,
					name,
					scope: scope ? (scopes[scope] ?? scope) : undefined,
					path: asString(skill?.path),
					enabled: typeof skill?.enabled === 'boolean' ? skill.enabled : undefined,
				},
			];
		});
	});
}

async function scanNative(
	agent: NativeAgent,
	cwd: string,
	home: string,
): Promise<AgentCapabilityInventory> {
	const agentHome =
		agent === 'codex'
			? process.env.CODEX_HOME || path.join(home, '.codex')
			: path.join(home, '.trae');
	const [configResult, skillsResult] = await (async () => {
		const client = new CodexAppServerClient({ codexBinary: nativeAgentBinary(agent), cwd });
		try {
			await client.connect(5_000);
			return await Promise.allSettled([
				client.request('config/read', { cwd }, 6_000),
				client.request('skills/list', { cwds: [cwd], forceReload: true }, 6_000),
			]);
		} catch (reason) {
			return [
				{ status: 'rejected', reason },
				{ status: 'rejected', reason },
			] as const;
		} finally {
			client.dispose();
		}
	})();
	const config =
		configResult.status === 'fulfilled'
			? asRecord(asRecord(configResult.value)?.config)
			: undefined;
	const instructions = await instructionFiles([
		{ dir: path.join(agentHome, 'AGENTS.md'), scope: '用户' },
		{ dir: path.join(cwd, 'AGENTS.md'), scope: '工作区' },
	]);
	const skills =
		skillsResult.status === 'fulfilled'
			? nativeSkills(skillsResult.value)
			: await listFiles(
					[
						{ dir: path.join(agentHome, 'skills'), scope: '用户' },
						{ dir: path.join(home, '.agents', 'skills'), scope: '用户 · 共享' },
						{ dir: path.join(cwd, '.agents', 'skills'), scope: '工作区 · 共享' },
						{
							dir: path.join(cwd, agent === 'codex' ? '.codex' : '.trae', 'skills'),
							scope: '工作区',
						},
					],
					'skill',
				);
	const profiles =
		agent === 'traex'
			? await traeProfiles([
					{ dir: path.join(agentHome, 'agents'), scope: '用户' },
					{ dir: path.join(cwd, '.trae', 'agents'), scope: '工作区' },
				])
			: [];
	const plugins: AgentResource[] = Object.entries(asRecord(config?.plugins) ?? {}).map(
		([name, plugin]) => ({
			kind: 'plugin',
			name,
			enabled:
				typeof asRecord(plugin)?.enabled === 'boolean'
					? (asRecord(plugin)?.enabled as boolean)
					: undefined,
		}),
	);
	return {
		agent,
		mode: config && skillsResult.status === 'fulfilled' ? 'native' : 'local',
		settings: [
			...scalar('CLI 默认模型', config?.model),
			...scalar('推理强度', config?.model_reasoning_effort),
			...scalar('沙箱', config?.sandbox_mode),
			...scalar('审批策略', config?.approval_policy),
			...scalar('审批人', config?.approvals_reviewer),
		],
		resources: [
			...skills,
			...mcpEntries(config?.mcp_servers),
			...plugins,
			...profiles,
			...instructions,
		],
		notice:
			!config || skillsResult.status !== 'fulfilled'
				? 'CLI 查询不完整。可确认的部分来自本地配置和文件。'
				: undefined,
	};
}

async function scanPi(cwd: string, home: string): Promise<AgentCapabilityInventory> {
	const piHome = path.join(home, '.pi', 'agent');
	const executor = new PiTaskExecutor();
	const availability = await executor.checkAvailability();
	const instructions = await instructionFiles([
		{ dir: path.join(piHome, 'AGENTS.md'), scope: '用户' },
		{ dir: path.join(cwd, 'AGENTS.md'), scope: '工作区' },
	]);
	const skills = await listFiles(
		[
			{ dir: path.join(piHome, 'skills'), scope: '用户' },
			{ dir: path.join(home, '.agents', 'skills'), scope: '用户 · 共享' },
			{ dir: path.join(cwd, '.agents', 'skills'), scope: '工作区 · 共享' },
			{ dir: path.join(cwd, '.pi', 'skills'), scope: '工作区' },
		],
		'skill',
	);
	return {
		agent: 'pi',
		mode: availability.available ? 'native' : 'local',
		settings: [...scalar('CLI 路径', piAgentBinary()), ...scalar('CLI 版本', availability.version)],
		resources: [...skills, ...instructions],
		notice: availability.available ? undefined : availability.reason,
	};
}

export async function readAgentInventory(
	cwd: string,
	gemini: { model: string; configured: boolean },
	home = homedir(),
): Promise<CapabilityInventory> {
	const agents = await Promise.all([
		scanNative('codex', cwd, home),
		scanNative('traex', cwd, home),
		scanPi(cwd, home),
		scanGemini(cwd, gemini, home),
	]);
	return { agents, updatedAt: Date.now() };
}
