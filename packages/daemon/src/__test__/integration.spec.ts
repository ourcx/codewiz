import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DesktopDriver, KeyboardActionInput } from '@codewiz/tools';
import { selectWorkbenchState, type AppStateSnapshot as UiAppStateSnapshot } from '@codewiz/ui';
import { UnifiedContextHub } from '../context/hub.js';
import { createDaemonServer } from '../gateway/server.js';
import { RuntimeRegistry, type WorkerRuntime } from '../runtime/worker-runtime.js';
import { SwarmEngine } from '../swarm/engine.js';
import { DaemonBuiltinTools, normalizeSkydiveKeys } from '../tools/builtin-packs.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codewiz-e2e-'));
	tempDirs.push(dir);
	return dir;
}

const mockPiRuntime: WorkerRuntime = {
	id: 'pi',
	capabilities: { persistent: true, steer: true, fork: true, customTools: true, switchModel: true },
	checkAvailability: async () => ({ available: true, version: '1.9.0-mock' }),
	startSession: async (o) => ({
		sessionId: o.sessionId,
		backend: 'pi',
		cwd: o.cwd,
		sessionRef: 'r1',
	}),
	sendPrompt: async () => ({ status: 'completed', text: '' }),
	steer: async () => ({ accepted: true }),
	switchModel: async () => undefined,
	abort: async () => undefined,
	disposeSession: async () => undefined,
	dispose: async () => undefined,
};

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
});

describe('Daemon <-> Tools <-> UI End-to-End Wiring', () => {
	it('mounts @codewiz/tools packs, exposes UI-compatible /v1/state, and wires Skydive lifecycle & WsBridge routes', async () => {
		const workspace = await makeTempDir();
		const storage = await makeTempDir();
		const token = 'integration-test-master-token-minimum-32-chars-ok';

		const runtimes = new RuntimeRegistry([mockPiRuntime]);
		const contextHub = new UnifiedContextHub({ workspaceRoot: workspace, storageDir: storage });
		const swarm = new SwarmEngine({
			workspaceRoot: workspace,
			storageDir: storage,
			runtimes,
			contextHub,
			enableStallMonitor: false,
		});
		const keyboardCalls: KeyboardActionInput[] = [];
		const mockDriver: DesktopDriver = {
			platform: 'darwin',
			healthCheck: async () => ({ ok: true, status: 'ready', checkedAt: Date.now() }),
			listDisplays: async () => [
				{ id: 'main', name: 'Main', width: 1280, height: 800, scaleFactor: 2, primary: true },
			],
			captureScreen: async () => ({
				buffer: Buffer.from('mock-jpeg'),
				mimeType: 'image/jpeg',
				width: 1280,
				height: 800,
				logicalWidth: 1280,
				logicalHeight: 800,
				scaleFactor: 1,
				displayId: 'main',
			}),
			mouse: async () => ({ ok: true }),
			keyboard: async (input) => {
				keyboardCalls.push(input);
				return { ok: true };
			},
			listWindows: async () => [],
			focusWindow: async () => ({ ok: true }),
			getUiTree: async () => ({ tree: [] }),
		};

		const builtinTools = new DaemonBuiltinTools({
			artifactsDir: path.join(storage, 'artifacts'),
			workspaceRoot: workspace,
			desktopDriver: mockDriver,
		});

		await Promise.all([contextHub.init(), swarm.init(), builtinTools.init()]);

		const handle = createDaemonServer({
			workspaceRoot: workspace,
			masterToken: token,
			storageDir: storage,
			swarm,
			contextHub,
			runtimes,
			extraTools: builtinTools.getTools(),
			toolPacksHealth: () => builtinTools.getHealth(),
			listArtifacts: () => builtinTools.listArtifacts(),
			readArtifact: (id) => builtinTools.readArtifactFile(id),
			skydive: builtinTools.createSkydiveAdapter(),
		});

		handle.server.listen(0, '127.0.0.1');
		await once(handle.server, 'listening');
		const addr = handle.server.address();
		if (!addr || typeof addr === 'string') {
			throw new Error('Expected TCP port');
		}
		const baseUrl = `http://127.0.0.1:${addr.port}`;
		const headers = {
			authorization: `Bearer ${token}`,
			'content-type': 'application/json',
		};

		try {
			// 1. Verify /v1/tools exposes Swarm + Browser + Computer + Skydive tools
			const toolsRes = (await fetch(`${baseUrl}/v1/tools`, { headers }).then((r) => r.json())) as {
				tools: Array<{ name: string }>;
				toolPacks: Array<{ id: string }>;
			};
			const toolNames = toolsRes.tools.map((t) => t.name);
			expect(toolNames).toContain('swarm_status');
			expect(toolNames).toContain('browser_open');
			expect(toolNames).toContain('computer_screenshot');
			expect(toolNames).toContain('skydive_start_session');
			expect(toolsRes.toolPacks.map((p) => p.id)).toEqual(['browser', 'computer', 'skydive']);

			// 2. Verify POST /v1/swarm & WsBridge route aliases (/v1/swarm/messages, /v1/context/entries, /v1/commands)
			const swarmInitRes = (await fetch(`${baseUrl}/v1/swarm`, {
				method: 'POST',
				headers,
				body: JSON.stringify({ title: 'Release Swarm', channel: 'review', description: 'CR 频道' }),
			}).then((r) => r.json())) as {
				session: { title: string };
				channels: Array<{ name: string }>;
			};
			expect(swarmInitRes.session.title).toBe('Release Swarm');
			expect(swarmInitRes.channels.some((c) => c.name === 'review')).toBe(true);

			const postRes = await fetch(`${baseUrl}/v1/swarm/messages`, {
				method: 'POST',
				headers,
				body: JSON.stringify({ channelId: 'general', text: 'hello from UI bridge' }),
			});
			expect(postRes.status).toBe(201);

			const entryRes = await fetch(`${baseUrl}/v1/context/entries`, {
				method: 'POST',
				headers,
				body: JSON.stringify({ id: 'e1', kind: 'note', label: 'API Note', preview: 'use WS' }),
			});
			expect(entryRes.status).toBe(201);

			// Upsert a rule, toggle it via UI's `ruleId` field, upsert & delete memory via UI command names
			await contextHub.patch({
				upsertRules: [
					{
						id: 'rule_ui_1',
						source: 'user',
						title: 'UI Rule',
						content: 'always verify',
						enabled: true,
						updatedAt: Date.now(),
					},
				],
			});
			const toggleRes = await fetch(`${baseUrl}/v1/commands`, {
				method: 'POST',
				headers,
				body: JSON.stringify({ type: 'context/toggle-rule', ruleId: 'rule_ui_1', enabled: false }),
			});
			expect(toggleRes.status).toBe(200);
			expect(contextHub.getState().globalRules.find((r) => r.id === 'rule_ui_1')?.enabled).toBe(
				false,
			);

			const memRes = await fetch(`${baseUrl}/v1/commands`, {
				method: 'POST',
				headers,
				body: JSON.stringify({ type: 'context/upsert-memory', key: 'env', value: 'local' }),
			});
			expect(memRes.status).toBe(200);

			const tempMem = await fetch(`${baseUrl}/v1/commands`, {
				method: 'POST',
				headers,
				body: JSON.stringify({ type: 'context/upsert-memory', key: 'temp', value: 'drop-me' }),
			});
			expect(tempMem.status).toBe(200);
			const delMem = await fetch(`${baseUrl}/v1/commands`, {
				method: 'POST',
				headers,
				body: JSON.stringify({ type: 'context/delete-memory', key: 'temp' }),
			});
			expect(delMem.status).toBe(200);
			expect(contextHub.getState().sharedMemory.some((m) => m.key === 'temp')).toBe(false);

			// 3. Verify real SkydiveManager start -> mode -> keyboard press/hotkey -> emergency-stop -> stop
			const startSky = (await fetch(`${baseUrl}/v1/skydive/sessions`, {
				method: 'POST',
				headers,
				body: JSON.stringify({ sessionId: 'sky_e2e', mode: 'observe', autoStart: false }),
			}).then((r) => r.json())) as { sessionId: string; mode: string };
			expect(startSky.sessionId).toBe('sky_e2e');
			expect(startSky.mode).toBe('observe');

			const modeRes = (await fetch(`${baseUrl}/v1/skydive/sessions/sky_e2e/mode`, {
				method: 'POST',
				headers,
				body: JSON.stringify({ mode: 'agent' }),
			}).then((r) => r.json())) as { mode: string };
			expect(modeRes.mode).toBe('agent');

			expect(normalizeSkydiveKeys({ key: 'Enter', modifiers: [] })).toEqual(['Enter']);
			expect(normalizeSkydiveKeys({ key: 'k', modifiers: ['meta', 'shift'] })).toEqual([
				'meta',
				'shift',
				'k',
			]);

			const pressRes = await fetch(`${baseUrl}/v1/skydive/sessions/sky_e2e/action`, {
				method: 'POST',
				headers,
				body: JSON.stringify({ source: 'human', kind: 'press', key: 'Enter', modifiers: [] }),
			});
			expect(pressRes.status).toBe(200);

			const hotkeyRes = await fetch(`${baseUrl}/v1/skydive/sessions/sky_e2e/action`, {
				method: 'POST',
				headers,
				body: JSON.stringify({
					source: 'human',
					kind: 'hotkey',
					key: 'k',
					modifiers: ['meta', 'shift'],
				}),
			});
			expect(hotkeyRes.status).toBe(200);
			expect(keyboardCalls).toEqual([
				{ action: 'press', text: undefined, key: 'Enter', keys: ['Enter'] },
				{
					action: 'hotkey',
					text: undefined,
					key: 'meta',
					keys: ['meta', 'shift', 'k'],
				},
			]);

			const stopEmergency = (await fetch(`${baseUrl}/v1/skydive/emergency-stop`, {
				method: 'POST',
				headers,
				body: JSON.stringify({ sessionId: 'sky_e2e' }),
			}).then((r) => r.json())) as { stopped: boolean; mode?: string };
			expect(stopEmergency.stopped).toBe(true);
			expect(stopEmergency.mode).toBe('paused');

			// 4. Verify GET /v1/state parses cleanly through @codewiz/ui selectWorkbenchState!
			const rawState = (await fetch(`${baseUrl}/v1/state`, { headers }).then((r) =>
				r.json(),
			)) as UiAppStateSnapshot;
			const viewState = selectWorkbenchState(rawState);
			expect(viewState.workspaceRoot).toBe(workspace);
			expect(viewState.members.some((m) => m.name === 'coordinator')).toBe(true);
			expect(viewState.messages.some((m) => m.text === 'hello from UI bridge')).toBe(true);
			expect(viewState.contextHub.entries.some((e) => e.id === 'e1')).toBe(true);
			expect(viewState.contextHub.memory.some((m) => m.key === 'env' && m.value === 'local')).toBe(
				true,
			);
			expect(viewState.skydive.sessionId).toBe('sky_e2e');
			expect(viewState.skydive.mode).toBe('paused');

			const stopSky = await fetch(`${baseUrl}/v1/skydive/sessions/sky_e2e/stop`, {
				method: 'POST',
				headers,
				body: JSON.stringify({}),
			});
			expect(stopSky.status).toBe(200);
		} finally {
			await handle.dispose();
			await builtinTools.dispose();
			await swarm.dispose();
		}
	});
});
