import * as fs from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import * as path from 'node:path';
import type {
	AppStateSnapshot,
	BoardPostRequest,
	ClientCommand,
	ContextHubPatch,
	DaemonHealthResponse,
	EditorSyncPayload,
	RemoteExchangeRequest,
	RemoteScope,
	SwarmAddRequest,
	SwarmSwitchModelRequest,
	ToolArtifact,
	ToolPackHealth,
} from '@codewiz/shared';
import type { UnifiedContextHub } from '../context/hub.js';
import type { RuntimeRegistry } from '../runtime/worker-runtime.js';
import type { SwarmEngine } from '../swarm/engine.js';
import { makeSwarmTools, type DaemonAgentTool } from '../swarm/swarm-tools.js';
import { RemoteAuthManager, type AuthPrincipal } from './remote-auth.js';
import { WsHub } from './ws-hub.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DAEMON_VERSION = '0.1.0';

export interface SkydiveGatewayAdapter {
	startSession(input: Record<string, unknown>): Promise<unknown>;
	sendAction(input: Record<string, unknown>): Promise<unknown>;
	setMode?(
		sessionId: string | undefined,
		mode: 'observe' | 'agent' | 'human' | 'paused',
		reason?: string,
	): Promise<unknown>;
	stopSession?(sessionId?: string): Promise<unknown>;
	emergencyStop(sessionId?: string): Promise<{ stopped: boolean; sessionId?: string }>;
	getStateSnapshot?(): Record<string, unknown>;
}

export interface DaemonServerOptions {
	workspaceRoot: string;
	masterToken: string;
	storageDir?: string;
	swarm: SwarmEngine;
	contextHub: UnifiedContextHub;
	runtimes: RuntimeRegistry;
	auth?: RemoteAuthManager;
	extraTools?: DaemonAgentTool[];
	toolPacksHealth?: () => ToolPackHealth[];
	listArtifacts?: () => ToolArtifact[];
	readArtifact?: (artifactId: string) => Promise<{ buffer: Buffer; mimeType: string } | undefined>;
	skydive?: SkydiveGatewayAdapter;
	pwaDir?: string;
	allowRemote?: boolean;
}

export interface DaemonServerHandle {
	server: Server;
	wsHub: WsHub;
	auth: RemoteAuthManager;
	dispose: () => Promise<void>;
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of request) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > MAX_BODY_BYTES) {
			throw new Error('请求体超过大小限制。');
		}
		chunks.push(buf);
	}
	const raw = Buffer.concat(chunks).toString('utf8').trim();
	if (!raw) {
		return {};
	}
	const parsed: unknown = JSON.parse(raw);
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('请求体必须为 JSON 对象。');
	}
	return parsed as Record<string, unknown>;
}

const MIME_TYPES: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'application/javascript; charset=utf-8',
	'.mjs': 'application/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.ico': 'image/x-icon',
	'.woff2': 'font/woff2',
};

export function createDaemonServer(options: DaemonServerOptions): DaemonServerHandle {
	const startedAt = Date.now();
	const auth =
		options.auth ??
		new RemoteAuthManager({
			masterToken: options.masterToken,
			storageDir: options.storageDir,
		});

	const toolsMap = new Map<string, DaemonAgentTool>();
	for (const tool of [
		...makeSwarmTools({
			swarm: options.swarm,
			contextHub: options.contextHub,
			runtimes: options.runtimes,
		}),
		...(options.extraTools ?? []),
	]) {
		toolsMap.set(tool.name, tool);
	}

	const requireScope = (principal: AuthPrincipal, scope: RemoteScope) => {
		if (!auth.hasScope(principal, scope)) {
			throw Object.assign(new Error(`权限不足，需要作用域：${scope}`), { statusCode: 403 });
		}
	};

	const executeCommand = async (
		command: ClientCommand,
		principal: AuthPrincipal,
	): Promise<unknown> => {
		switch (command.type) {
			case 'swarm.add':
				requireScope(principal, 'command');
				return options.swarm.addMember(command.payload);
			case 'swarm.kill':
				requireScope(principal, 'command');
				return options.swarm.killMember(command.payload);
			case 'swarm.model':
				requireScope(principal, 'command');
				return options.swarm.switchModel(command.payload);
			case 'board.post':
				requireScope(principal, 'command');
				return options.swarm.postMessage(command.payload);
			case 'context.patch':
				requireScope(principal, 'command');
				return options.contextHub.patch(command.payload);
			case 'skydive.emergency_stop':
				requireScope(principal, 'skydive');
				return (
					(await options.skydive?.emergencyStop(command.payload?.sessionId)) ?? {
						stopped: true,
						sessionId: command.payload?.sessionId,
					}
				);
			default:
				throw new Error(`未支持的命令类型：${(command as { type: string }).type}`);
		}
	};

	let remoteEnabled = Boolean(options.allowRemote);
	let latestPairing:
		| { code: string; url: string; pairUrl: string; expiresAt: number; scopes: RemoteScope[] }
		| undefined;

	const buildUiState = (): Record<string, unknown> => {
		const swarmSnap = options.swarm.getSnapshot();
		const ctxState = options.contextHub.getState();
		const devices = auth.listDevices();
		const envRecord: Record<string, string> = {
			workspaceRoot: ctxState.workspaceRoot,
			...(ctxState.environment.gitBranch ? { gitBranch: ctxState.environment.gitBranch } : {}),
			...(ctxState.environment.headCommit
				? { headCommit: ctxState.environment.headCommit.slice(0, 7) }
				: {}),
			dirtyFiles: String(ctxState.environment.dirtyFiles.length),
			...(ctxState.environment.activeEditor
				? { activeEditor: ctxState.environment.activeEditor.path }
				: {}),
		};
		return {
			rev: wsHub.getSeq(),
			seq: wsHub.getSeq(),
			workspaceRoot: options.workspaceRoot,
			swarm: {
				session: swarmSnap.session,
				channels: swarmSnap.channels,
				roster: swarmSnap.roster,
				members: swarmSnap.roster.map((m) => ({
					name: m.name,
					role: m.role,
					backend: m.backend,
					model: m.model,
					state: m.state,
					workspaceMode: m.workspaceMode,
					worktreeBranch: m.worktree?.branch,
					lastActiveAt: m.lastActivityAt,
				})),
				recentMessages: swarmSnap.recentMessages,
				messages: swarmSnap.recentMessages,
				approvals: [],
			},
			contextHub: {
				...ctxState,
				rules: ctxState.globalRules.map((r) => ({
					id: r.id,
					title: r.title,
					content: r.content,
					enabled: r.enabled,
					scope: r.source,
				})),
				entries: ctxState.pinnedItems.map((item) => ({
					id: item.id,
					kind:
						item.kind === 'file' ||
						item.kind === 'selection' ||
						item.kind === 'note' ||
						item.kind === 'board_ref'
							? item.kind
							: 'snapshot',
					label: item.label,
					path: item.path,
					lineStart: item.lineStart,
					lineEnd: item.lineEnd,
					preview: item.inlinePreview,
					freshness: item.freshness,
				})),
				memory: ctxState.sharedMemory,
				environment: envRecord,
			},
			tasks: [],
			tools: {
				pendingApprovals: [],
				executions: [],
				packs: options.toolPacksHealth?.() ?? [],
			},
			toolPacks: options.toolPacksHealth?.() ?? [],
			artifacts: options.listArtifacts?.() ?? [],
			skydive: options.skydive?.getStateSnapshot?.() ?? {
				active: false,
				mode: 'observe',
				fps: 5,
				quality: 70,
				sourceKind: 'desktop',
				overlays: [],
			},
			remote: {
				enabled: remoteEnabled,
				pairing: latestPairing && Date.now() < latestPairing.expiresAt ? latestPairing : undefined,
				devices: devices.map((d) => ({
					deviceId: d.sessionId,
					label: d.deviceName,
					scopes: d.scopes,
					connected: true,
					pairedAt: d.createdAt,
					lastSeenAt: d.lastSeenAt,
				})),
			},
			remoteDevices: devices,
			chat: {
				isStreaming: swarmSnap.roster.some((m) => m.state === 'working'),
			},
			updatedAt: Date.now(),
		};
	};

	const buildSnapshot = (): AppStateSnapshot => buildUiState() as unknown as AppStateSnapshot;

	const wsHub = new WsHub({
		auth,
		getSnapshot: buildSnapshot,
		onCommand: executeCommand,
		onSkydiveControl: async (sessionId, message, principal) => {
			requireScope(principal, 'skydive');
			if (message.type === 'skydive.emergency_stop' || message.mode === 'paused') {
				const res = (await options.skydive?.emergencyStop(sessionId)) ?? {
					stopped: true,
					sessionId,
				};
				wsHub.broadcastEvent('skydive', 'skydive.emergency_stop', res);
				return res;
			}
			return options.skydive?.sendAction({ sessionId, ...message }) ?? { ok: true };
		},
	});

	const sendJson = (response: ServerResponse, status: number, payload: unknown) => {
		response.writeHead(status, {
			'content-type': 'application/json; charset=utf-8',
			'cache-control': 'no-store',
			'access-control-allow-origin': '*',
			'access-control-allow-headers': 'authorization, content-type',
			'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
		});
		response.end(JSON.stringify(payload));
	};

	const server = createServer(async (request, response) => {
		if (request.method === 'OPTIONS') {
			response.writeHead(204, {
				'access-control-allow-origin': '*',
				'access-control-allow-headers': 'authorization, content-type',
				'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
			});
			response.end();
			return;
		}

		const url = new URL(request.url ?? '/', 'http://127.0.0.1');

		// 1. Static PWA hosting (/app/*)
		if (request.method === 'GET' && (url.pathname === '/app' || url.pathname.startsWith('/app/'))) {
			await servePwaAsset(options.pwaDir, url.pathname, response, sendJson);
			return;
		}

		// 2. Public pairing code exchange endpoint (protected by single-use TTL + 5-attempt lockout)
		if (request.method === 'POST' && url.pathname === '/v1/remote/exchange') {
			try {
				const body = (await readJsonBody(request)) as unknown as RemoteExchangeRequest;
				if (typeof body.code !== 'string' || !body.code.trim()) {
					sendJson(response, 400, { error: '缺少配对码 code。' });
					return;
				}
				const exchanged = await auth.exchangePairingCode({
					code: body.code,
					deviceName: typeof body.deviceName === 'string' ? body.deviceName : 'Mobile Device',
					platform: typeof body.platform === 'string' ? body.platform : undefined,
				});
				wsHub.broadcastEvent('system', 'remote.devices', { devices: auth.listDevices() });
				sendJson(response, 200, exchanged);
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				sendJson(response, msg.includes('锁定') ? 429 : 401, { error: msg });
			}
			return;
		}

		// 3. Health check (minimal if unauthenticated; detailed if authenticated)
		if (request.method === 'GET' && url.pathname === '/v1/health') {
			const principal = auth.authenticateHeader(request.headers.authorization);
			if (!principal) {
				sendJson(response, 200, { ok: true, version: DAEMON_VERSION });
				return;
			}
			const backends = await options.runtimes.checkAll();
			const payload: DaemonHealthResponse = {
				ok: true,
				version: DAEMON_VERSION,
				pid: process.pid,
				uptimeMs: Date.now() - startedAt,
				workspaceRoot: options.workspaceRoot,
				activeSwarmId: options.swarm.getStatus().session.swarmId,
				wsClients: wsHub.getClientCount(),
				backends,
				toolPacks: options.toolPacksHealth?.() ?? [],
			};
			sendJson(response, 200, payload);
			return;
		}

		// 4. All remaining /v1/* routes require Bearer auth
		const principal = auth.authenticateHeader(request.headers.authorization);
		if (!principal) {
			sendJson(response, 401, { error: '守护进程认证失败。' });
			return;
		}

		try {
			await options.swarm.init();
			await options.contextHub.init();

			// ---- Unified State & Legacy Task Alias ----
			if (url.pathname === '/v1/state' && request.method === 'GET') {
				requireScope(principal, 'read');
				sendJson(response, 200, buildUiState());
				return;
			}
			if (url.pathname === '/v1/tasks' && request.method === 'GET') {
				requireScope(principal, 'read');
				sendJson(response, 200, { workspaceRoot: options.workspaceRoot, tasks: [] });
				return;
			}

			// ---- Remote management (master-only) ----
			if (url.pathname === '/v1/remote/pair' && request.method === 'POST') {
				if (principal.kind !== 'master') {
					sendJson(response, 403, { error: '仅本地主控端可生成远程配对码。' });
					return;
				}
				const body = await readJsonBody(request);
				const scopes = Array.isArray(body.scopes) ? (body.scopes as RemoteScope[]) : undefined;
				const hostHeader = request.headers.host ?? '127.0.0.1:4876';
				const baseUrl =
					typeof body.baseUrl === 'string' && body.baseUrl.trim()
						? body.baseUrl
						: `http://${hostHeader}`;
				const pair = auth.createPairingCode(scopes, baseUrl);
				const urlValue = pair.pairUrl ?? `${baseUrl}/app/?pair=${pair.code}`;
				latestPairing = {
					code: pair.code,
					url: urlValue,
					pairUrl: urlValue,
					expiresAt: pair.expiresAt,
					scopes: pair.scopes,
				};
				wsHub.broadcastEvent('system', 'remote.pairing', latestPairing);
				sendJson(response, 200, { ...pair, url: urlValue });
				return;
			}
			if (url.pathname === '/v1/remote/revoke' && request.method === 'POST') {
				if (principal.kind !== 'master') {
					sendJson(response, 403, { error: '仅本地主控端可吊销远程设备。' });
					return;
				}
				const body = await readJsonBody(request);
				const deviceId =
					typeof body.deviceId === 'string' && body.deviceId.trim()
						? body.deviceId.trim()
						: undefined;
				if (deviceId) {
					await auth.revokeDevice(deviceId);
				} else {
					await auth.revokeAllDevices();
				}
				wsHub.broadcastEvent('system', 'remote.devices', { devices: auth.listDevices() });
				sendJson(response, 200, { revoked: true, deviceId: deviceId ?? 'all' });
				return;
			}
			if (url.pathname === '/v1/remote/devices' && request.method === 'GET') {
				if (principal.kind !== 'master') {
					sendJson(response, 403, { error: '仅本地主控端可查看配对设备列表。' });
					return;
				}
				sendJson(response, 200, { devices: auth.listDevices() });
				return;
			}
			const revokeMatch = /^\/v1\/remote\/devices\/([a-zA-Z0-9_-]+)$/.exec(url.pathname);
			if (revokeMatch && request.method === 'DELETE') {
				if (principal.kind !== 'master') {
					sendJson(response, 403, { error: '仅本地主控端可吊销远程设备。' });
					return;
				}
				const removed = await auth.revokeDevice(revokeMatch[1]!);
				if (!removed) {
					sendJson(response, 404, { error: '找不到目标远程设备会话。' });
					return;
				}
				wsHub.broadcastEvent('system', 'remote.devices', { devices: auth.listDevices() });
				sendJson(response, 200, { revoked: true, sessionId: revokeMatch[1] });
				return;
			}

			// ---- Swarm & Board ----
			if (url.pathname === '/v1/swarm' && request.method === 'GET') {
				requireScope(principal, 'read');
				sendJson(response, 200, options.swarm.getSnapshot());
				return;
			}
			if (url.pathname === '/v1/swarm' && request.method === 'POST') {
				requireScope(principal, 'command');
				const body = await readJsonBody(request);
				if (typeof body.title === 'string' && body.title.trim()) {
					await options.swarm.setTitle(body.title);
				}
				if (typeof body.channel === 'string' && body.channel.trim()) {
					await options.swarm.createChannel({
						name: body.channel,
						description: typeof body.description === 'string' ? body.description : undefined,
					});
				}
				sendJson(response, 200, options.swarm.getSnapshot());
				return;
			}
			if (url.pathname === '/v1/swarm/title' && request.method === 'POST') {
				requireScope(principal, 'command');
				const body = await readJsonBody(request);
				const session = await options.swarm.setTitle(String(body.title ?? ''));
				sendJson(response, 200, { session });
				return;
			}
			if (url.pathname === '/v1/swarm/channels' && request.method === 'POST') {
				requireScope(principal, 'command');
				const body = await readJsonBody(request);
				const channel = await options.swarm.createChannel({
					name: String(body.name ?? ''),
					description: typeof body.description === 'string' ? body.description : undefined,
					members: Array.isArray(body.members) ? (body.members as string[]) : undefined,
				});
				sendJson(response, 201, { channel });
				return;
			}
			if (url.pathname === '/v1/swarm/members' && request.method === 'POST') {
				requireScope(principal, 'command');
				const raw = await readJsonBody(request);
				const normalized: SwarmAddRequest = {
					...(raw as unknown as SwarmAddRequest),
					workspaceMode:
						(raw.workspaceMode as SwarmAddRequest['workspaceMode']) ??
						(raw.workspace as SwarmAddRequest['workspaceMode']),
					forkFrom:
						typeof raw.forkFrom === 'string'
							? raw.forkFrom
							: typeof raw.fork === 'string'
								? raw.fork
								: undefined,
				};
				const result = await options.swarm.addMember(normalized);
				sendJson(response, 201, result);
				return;
			}
			const memberMatch = /^\/v1\/swarm\/members\/([a-z0-9_-]+)(?:\/([a-z]+))?$/.exec(url.pathname);
			if (memberMatch) {
				const memberName = memberMatch[1]!;
				const subAction = memberMatch[2];
				if (request.method === 'DELETE' && !subAction) {
					requireScope(principal, 'command');
					const force = url.searchParams.get('force') === 'true';
					sendJson(response, 200, await options.swarm.killMember({ name: memberName, force }));
					return;
				}
				if ((request.method === 'POST' || request.method === 'PATCH') && subAction === 'model') {
					requireScope(principal, 'command');
					const body = (await readJsonBody(request)) as unknown as SwarmSwitchModelRequest;
					sendJson(response, 200, await options.swarm.switchModel({ ...body, name: memberName }));
					return;
				}
				if (request.method === 'POST' && subAction === 'merge') {
					requireScope(principal, 'command');
					sendJson(response, 200, await options.swarm.mergeMemberWorktree(memberName));
					return;
				}
				if (request.method === 'POST' && subAction === 'discard') {
					requireScope(principal, 'command');
					await options.swarm.discardMemberWorktree(memberName);
					sendJson(response, 200, { discarded: true, member: memberName });
					return;
				}
			}
			if (url.pathname === '/v1/swarm/board' && request.method === 'GET') {
				requireScope(principal, 'read');
				const sinceParam = url.searchParams.get('since');
				const limitParam = url.searchParams.get('limit');
				const seqsParam = url.searchParams.get('seqs');
				sendJson(
					response,
					200,
					options.swarm.readBoard({
						channelId: url.searchParams.get('channelId') ?? undefined,
						since: sinceParam !== null ? Number(sinceParam) : undefined,
						limit: limitParam !== null ? Number(limitParam) : undefined,
						seqs: seqsParam
							? seqsParam
									.split(',')
									.map((s) => Number.parseInt(s.trim(), 10))
									.filter((n) => Number.isInteger(n))
							: undefined,
					}),
				);
				return;
			}
			if (
				(url.pathname === '/v1/swarm/board' || url.pathname === '/v1/swarm/messages') &&
				request.method === 'POST'
			) {
				requireScope(principal, 'command');
				const body = (await readJsonBody(request)) as unknown as BoardPostRequest;
				const msg = await options.swarm.postMessage({
					...body,
					author: body.author || 'user',
				});
				sendJson(response, 201, msg);
				return;
			}

			// ---- Unified Context Hub ----
			if (url.pathname === '/v1/context' && request.method === 'GET') {
				requireScope(principal, 'read');
				sendJson(response, 200, options.contextHub.getState());
				return;
			}
			if (url.pathname === '/v1/context' && request.method === 'PATCH') {
				requireScope(principal, 'command');
				const body = (await readJsonBody(request)) as unknown as ContextHubPatch;
				const event = await options.contextHub.patch(body);
				sendJson(response, 200, event);
				return;
			}
			if (url.pathname === '/v1/context/entries' && request.method === 'POST') {
				requireScope(principal, 'command');
				const entry = await readJsonBody(request);
				const event = await options.contextHub.patch({
					upsertItems: [
						{
							id:
								typeof entry.id === 'string' && entry.id.trim()
									? entry.id.trim()
									: `ctx_${Date.now().toString(36)}`,
							kind:
								entry.kind === 'file' ||
								entry.kind === 'selection' ||
								entry.kind === 'diff' ||
								entry.kind === 'doc' ||
								entry.kind === 'note' ||
								entry.kind === 'url' ||
								entry.kind === 'board_ref' ||
								entry.kind === 'image'
									? entry.kind
									: 'note',
							label: typeof entry.label === 'string' ? entry.label : '上下文条目',
							path: typeof entry.path === 'string' ? entry.path : undefined,
							lineStart: typeof entry.lineStart === 'number' ? entry.lineStart : undefined,
							lineEnd: typeof entry.lineEnd === 'number' ? entry.lineEnd : undefined,
							inlinePreview:
								typeof entry.preview === 'string'
									? entry.preview
									: typeof entry.inlinePreview === 'string'
										? entry.inlinePreview
										: undefined,
							source: 'web',
							pinnedAt: Date.now(),
						},
					],
				});
				sendJson(response, 201, event);
				return;
			}
			if (url.pathname === '/v1/context/entries' && request.method === 'DELETE') {
				requireScope(principal, 'command');
				const event = await options.contextHub.patch({ clearItems: true });
				sendJson(response, 200, event);
				return;
			}
			const ctxEntryMatch = /^\/v1\/context\/entries\/([^/]+)$/.exec(url.pathname);
			if (ctxEntryMatch && request.method === 'DELETE') {
				requireScope(principal, 'command');
				const event = await options.contextHub.patch({
					removeItemIds: [decodeURIComponent(ctxEntryMatch[1]!)],
				});
				sendJson(response, 200, event);
				return;
			}
			if (url.pathname === '/v1/context/editor-sync' && request.method === 'POST') {
				requireScope(principal, 'command');
				const body = (await readJsonBody(request)) as unknown as EditorSyncPayload;
				const event = await options.contextHub.editorSync(body);
				sendJson(response, 200, event);
				return;
			}
			if (url.pathname === '/v1/artifacts' && request.method === 'GET') {
				requireScope(principal, 'read');
				sendJson(response, 200, { artifacts: options.listArtifacts?.() ?? [] });
				return;
			}
			const artifactMatch = /^\/v1\/artifacts\/([a-zA-Z0-9_-]+)$/.exec(url.pathname);
			if (artifactMatch && request.method === 'GET' && options.readArtifact) {
				requireScope(principal, 'read');
				const file = await options.readArtifact(artifactMatch[1]!);
				if (!file) {
					sendJson(response, 404, { error: '找不到 Artifact。' });
					return;
				}
				response.writeHead(200, {
					'content-type': file.mimeType,
					'cache-control': 'private, max-age=3600',
				});
				response.end(file.buffer);
				return;
			}
			const blobMatch = /^\/v1\/context\/blobs\/([a-f0-9]{64})$/i.exec(url.pathname);
			if (blobMatch && request.method === 'GET') {
				requireScope(principal, 'read');
				const data = await options.contextHub.readBlob(blobMatch[1]!);
				if (!data) {
					sendJson(response, 404, { error: '找不到上下文 Blob。' });
					return;
				}
				response.writeHead(200, {
					'content-type': 'application/octet-stream',
					'cache-control': 'private, max-age=3600',
				});
				response.end(data);
				return;
			}

			// ---- Tools ----
			if (url.pathname === '/v1/tools' && request.method === 'GET') {
				requireScope(principal, 'read');
				sendJson(response, 200, {
					tools: [...toolsMap.values()].map(
						({ name, description, category, sideEffect, inputSchema }) => ({
							name,
							description,
							category,
							sideEffect,
							inputSchema,
						}),
					),
					toolPacks: options.toolPacksHealth?.() ?? [],
				});
				return;
			}
			const toolInvokeMatch = /^\/v1\/tools\/([a-zA-Z0-9_-]+)\/invoke$/.exec(url.pathname);
			if (toolInvokeMatch && request.method === 'POST') {
				requireScope(principal, 'command');
				const tool = toolsMap.get(toolInvokeMatch[1]!);
				if (!tool) {
					sendJson(response, 404, { error: `找不到工具：${toolInvokeMatch[1]}` });
					return;
				}
				const body = await readJsonBody(request);
				const result = await tool.handler(
					(body.args as Record<string, unknown> | undefined) ?? body,
					{ caller: typeof body.caller === 'string' ? body.caller : 'user' },
				);
				sendJson(response, 200, { ok: true, result });
				return;
			}

			// ---- Skydive Control & Emergency Stop ----
			if (
				(url.pathname === '/v1/skydive/start' || url.pathname === '/v1/skydive/sessions') &&
				request.method === 'POST'
			) {
				requireScope(principal, 'skydive');
				const body = await readJsonBody(request);
				const result = (await options.skydive?.startSession(body)) ?? {
					sessionId: 'default',
					mode: body.mode ?? 'observe',
				};
				wsHub.broadcastEvent('skydive', 'skydive.started', result);
				sendJson(response, 200, result);
				return;
			}
			const skySessionMatch =
				/^\/v1\/skydive\/sessions\/([a-zA-Z0-9_-]+)\/(action|mode|stop)$/.exec(url.pathname);
			if (skySessionMatch && request.method === 'POST') {
				requireScope(principal, 'skydive');
				const sessionId = skySessionMatch[1]!;
				const sub = skySessionMatch[2]!;
				const body = await readJsonBody(request);
				if (sub === 'action') {
					const result = (await options.skydive?.sendAction({ sessionId, ...body })) ?? {
						ok: true,
					};
					sendJson(response, 200, result);
					return;
				}
				if (sub === 'mode') {
					const mode = body.mode as 'observe' | 'agent' | 'human' | 'paused';
					const result = (await options.skydive?.setMode?.(sessionId, mode, 'http')) ?? {
						sessionId,
						mode,
					};
					wsHub.broadcastEvent('skydive', 'skydive.mode', result);
					sendJson(response, 200, result);
					return;
				}
				const result = (await options.skydive?.stopSession?.(sessionId)) ?? {
					stopped: true,
					sessionId,
				};
				wsHub.broadcastEvent('skydive', 'skydive.stopped', result);
				sendJson(response, 200, result);
				return;
			}
			if (url.pathname === '/v1/skydive/action' && request.method === 'POST') {
				requireScope(principal, 'skydive');
				const body = await readJsonBody(request);
				const result = (await options.skydive?.sendAction(body)) ?? { ok: true };
				sendJson(response, 200, result);
				return;
			}
			if (url.pathname === '/v1/skydive/stop' && request.method === 'POST') {
				requireScope(principal, 'skydive');
				const body = await readJsonBody(request);
				const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
				const result = (await options.skydive?.stopSession?.(sessionId)) ?? {
					stopped: true,
					sessionId,
				};
				wsHub.broadcastEvent('skydive', 'skydive.stopped', result);
				sendJson(response, 200, result);
				return;
			}
			if (url.pathname === '/v1/skydive/emergency-stop' && request.method === 'POST') {
				requireScope(principal, 'skydive');
				const body = await readJsonBody(request);
				const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
				const result = (await options.skydive?.emergencyStop(sessionId)) ?? {
					stopped: true,
					sessionId,
				};
				wsHub.broadcastEvent('skydive', 'skydive.emergency_stop', result);
				sendJson(response, 200, result);
				return;
			}

			// ---- Settings & Generic Command Bridge ----
			if (url.pathname === '/v1/settings' && request.method === 'PUT') {
				requireScope(principal, 'command');
				const body = await readJsonBody(request);
				const event = await options.contextHub.patch({
					runtimeDefaults: body as ContextHubPatch['runtimeDefaults'],
				});
				sendJson(response, 200, event);
				return;
			}
			if (url.pathname === '/v1/commands' && request.method === 'POST') {
				requireScope(principal, 'command');
				const cmd = await readJsonBody(request);
				const type = typeof cmd.type === 'string' ? cmd.type : '';
				if (type === 'context/toggle-rule') {
					const ruleId = String(cmd.ruleId ?? cmd.id ?? '');
					const existing = options.contextHub.getState().globalRules.find((r) => r.id === ruleId);
					if (!existing) {
						sendJson(response, 404, { error: `找不到规则：${ruleId}` });
						return;
					}
					const event = await options.contextHub.patch({
						upsertRules: [{ ...existing, enabled: Boolean(cmd.enabled), updatedAt: Date.now() }],
					});
					sendJson(response, 200, event);
					return;
				}
				if (type === 'context/upsert-memory' || type === 'context/set-memory') {
					const event = await options.contextHub.patch({
						upsertMemory: [
							{
								key: String(cmd.key ?? ''),
								value: String(cmd.value ?? ''),
								tags: [],
								updatedBy: 'user',
								updatedAt: Date.now(),
							},
						],
					});
					sendJson(response, 200, event);
					return;
				}
				if (type === 'context/delete-memory' || type === 'context/remove-memory') {
					const event = await options.contextHub.patch({
						removeMemoryKeys: [String(cmd.key ?? '')],
					});
					sendJson(response, 200, event);
					return;
				}
				if (type === 'swarm/wake') {
					const name = String(cmd.name ?? 'coordinator');
					const msg = await options.swarm.postMessage({
						author: 'user',
						text: `@${name} ${typeof cmd.message === 'string' && cmd.message.trim() ? cmd.message.trim() : '请汇报当前进度并继续推进。'}`,
					});
					sendJson(response, 200, msg);
					return;
				}
				if (type === 'chat/send') {
					const payload = (cmd.payload as Record<string, unknown> | undefined) ?? cmd;
					const text = String(payload.message ?? payload.text ?? '').trim();
					if (!text) {
						sendJson(response, 400, { error: '消息不能为空。' });
						return;
					}
					const msg = await options.swarm.postMessage({
						channelId: typeof payload.channelId === 'string' ? payload.channelId : undefined,
						author: 'user',
						text: text.includes('@') ? text : `@coordinator ${text}`,
					});
					sendJson(response, 201, msg);
					return;
				}
				if (type === 'remote/toggle') {
					remoteEnabled = Boolean(cmd.enabled);
					wsHub.broadcastEvent('system', 'remote.toggled', { enabled: remoteEnabled });
					sendJson(response, 200, { enabled: remoteEnabled });
					return;
				}
				sendJson(response, 200, { ok: true, ignored: type });
				return;
			}

			sendJson(response, 404, { error: `未找到路由：${request.method} ${url.pathname}` });
		} catch (error) {
			const statusCode =
				typeof (error as { statusCode?: unknown })?.statusCode === 'number'
					? (error as { statusCode: number }).statusCode
					: 400;
			sendJson(response, statusCode, {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	});

	server.on('upgrade', (request, socket, head) => {
		const handled = wsHub.handleUpgrade(request, socket, head);
		if (!handled) {
			socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
			socket.destroy();
		}
	});

	const dispose = async () => {
		wsHub.dispose();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	};

	return { server, wsHub, auth, dispose };
}

async function servePwaAsset(
	pwaDir: string | undefined,
	pathname: string,
	response: ServerResponse,
	sendJson: (res: ServerResponse, status: number, payload: unknown) => void,
): Promise<void> {
	if (!pwaDir) {
		sendJson(response, 404, { error: '未配置静态 PWA 产物目录。' });
		return;
	}
	const root = path.resolve(pwaDir);
	const rel = pathname.replace(/^\/app\/?/, '') || 'index.html';
	const candidate = path.resolve(root, rel);
	if (!candidate.startsWith(root + path.sep) && candidate !== root) {
		sendJson(response, 403, { error: '非法静态资源路径。' });
		return;
	}
	let filePath = candidate;
	try {
		const st = await fs.stat(filePath);
		if (st.isDirectory()) {
			filePath = path.join(filePath, 'index.html');
		}
	} catch {
		filePath = path.join(root, 'index.html');
	}
	try {
		const content = await fs.readFile(filePath);
		const ext = path.extname(filePath).toLowerCase();
		response.writeHead(200, {
			'content-type': MIME_TYPES[ext] ?? 'application/octet-stream',
			'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
		});
		response.end(content);
	} catch {
		sendJson(response, 404, { error: '找不到 PWA 文件。' });
	}
}
