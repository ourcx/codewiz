import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { SwarmBackend } from '@codewiz/shared';
import { UnifiedContextHub } from '../context/hub.js';
import {
	RuntimeRegistry,
	type StartSessionOptions,
	type WorkerRuntime,
	type WorkerSessionHandle,
	type WorkerTurnCallbacks,
	type WorkerTurnResult,
} from '../runtime/worker-runtime.js';
import { SwarmEngine } from '../swarm/engine.js';
import { makeSwarmTools } from '../swarm/swarm-tools.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempGitRepo(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codewiz-swarm-engine-'));
	tempDirs.push(dir);
	await execFileAsync('git', ['init'], { cwd: dir });
	await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
	await execFileAsync('git', ['config', 'user.email', 'test@local'], { cwd: dir });
	await fs.writeFile(path.join(dir, 'README.md'), 'init\n', 'utf8');
	await execFileAsync('git', ['add', '-A'], { cwd: dir });
	await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir });
	return dir;
}

class MockWorkerRuntime implements WorkerRuntime {
	public readonly capabilities = {
		persistent: true,
		steer: true,
		fork: true,
		customTools: true,
		switchModel: true,
	};
	public readonly started: StartSessionOptions[] = [];
	public readonly prompts: Array<{ sessionId: string; prompt: string }> = [];
	public readonly forked: Array<{ sourceSessionRef: string; sessionId: string }> = [];

	public constructor(
		public readonly id: SwarmBackend,
		private readonly handler?: (
			sessionId: string,
			prompt: string,
			cwd: string,
		) => Promise<string> | string,
	) {}

	private readonly cwds = new Map<string, string>();

	public async checkAvailability() {
		return { available: true, version: 'mock-1.0' };
	}

	public async startSession(options: StartSessionOptions): Promise<WorkerSessionHandle> {
		this.started.push(options);
		this.cwds.set(options.sessionId, options.cwd);
		return {
			sessionId: options.sessionId,
			backend: this.id,
			cwd: options.cwd,
			model: options.model,
			sessionRef: options.resumeSessionRef ?? `ref_${options.sessionId}`,
		};
	}

	public async forkSession(
		sourceSessionRef: string,
		options: Omit<StartSessionOptions, 'forkFromSessionRef'>,
	): Promise<WorkerSessionHandle> {
		this.forked.push({ sourceSessionRef, sessionId: options.sessionId });
		return this.startSession({ ...options, forkFromSessionRef: sourceSessionRef });
	}

	public async sendPrompt(
		sessionId: string,
		prompt: string,
		callbacks?: WorkerTurnCallbacks,
	): Promise<WorkerTurnResult> {
		this.prompts.push({ sessionId, prompt });
		const cwd = this.cwds.get(sessionId) ?? process.cwd();
		const text = this.handler ? await this.handler(sessionId, prompt, cwd) : '';
		if (text) {
			callbacks?.onTextDelta?.(text);
		}
		return { status: 'completed', text, sessionRef: `ref_${sessionId}` };
	}

	public async steer() {
		return { accepted: true };
	}

	public async switchModel() {
		return;
	}

	public async abort() {
		return;
	}

	public async disposeSession() {
		return;
	}

	public async dispose() {
		return;
	}
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) {
			throw new Error('waitFor timed out');
		}
		await new Promise((r) => setTimeout(r, 15));
	}
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
});

describe('SwarmEngine', () => {
	it('handles sharding, @mention doorbell wakeup, #seq refs, fork, persistence revive, and stall monitor', async () => {
		const repo = await makeTempGitRepo();
		const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codewiz-swarm-store-'));
		tempDirs.push(storageDir);

		const piRuntime = new MockWorkerRuntime('pi', (sessionId, prompt) => {
			if (sessionId.endsWith('__worker-1') && prompt.includes('slice A')) {
				return '@coordinator [done] slice A finished';
			}
			return '';
		});
		const codexRuntime = new MockWorkerRuntime('codex');
		const runtimes = new RuntimeRegistry([piRuntime, codexRuntime]);
		const contextHub = new UnifiedContextHub({ workspaceRoot: repo, storageDir });
		await contextHub.init();

		const engine = new SwarmEngine({
			workspaceRoot: repo,
			storageDir,
			swarmId: 'demo',
			runtimes,
			contextHub,
			enableStallMonitor: false,
			stallThresholdMs: 50,
		});
		await engine.init();

		// 1. Sharded addMember (tasks -> worker-1, worker-2)
		const added = await engine.addMember({
			name: 'worker',
			backend: 'pi',
			brief: 'implement feature',
			tasks: ['slice A', 'slice B'],
		});
		expect(added.members.map((m) => m.name)).toEqual(['worker-1', 'worker-2']);

		await waitFor(
			() =>
				piRuntime.prompts.some((p) => p.sessionId === 'demo__worker-1') &&
				piRuntime.prompts.some((p) => p.sessionId === 'demo__worker-2'),
		);
		// worker-1 posted [done] mentioning @coordinator, which also wakes coordinator!
		await waitFor(() => piRuntime.prompts.some((p) => p.sessionId === 'demo__coordinator'));

		// 2. Group prefix @worker wakes worker-1 & worker-2, and resolves #1 reference
		const beforeCount = piRuntime.prompts.length;
		await engine.postMessage({
			author: 'user',
			text: '@worker 请复核 #1 的需求细节',
		});
		await waitFor(() => piRuntime.prompts.length >= beforeCount + 2);
		const lastWorkerPrompt = piRuntime.prompts
			.filter((p) => p.sessionId === 'demo__worker-2')
			.pop()?.prompt;
		expect(lastWorkerPrompt).toContain('#1');

		// 3. Hot context fork from worker-1
		await engine.addMember({
			name: 'verifier',
			role: 'verifier',
			backend: 'pi',
			forkFrom: 'worker-1',
			brief: 'verify slice A',
		});
		await waitFor(() => piRuntime.forked.some((f) => f.sessionId === 'demo__verifier'));
		expect(piRuntime.forked[0]?.sourceSessionRef).toBe('ref_demo__worker-1');

		// 4. StallMonitor nudges coordinator when an unclosed brief (worker-2) sits idle
		await waitFor(() => engine.getMember('worker-2')?.state === 'waiting');
		const nudge = await engine.checkStall(Date.now() + 10_000);
		expect(nudge?.kind).toBe('stall_nudge');
		expect(nudge?.mentions).toContain('coordinator');

		await engine.dispose();

		// 5. Daemon restart recovery: persisted members load as `stopped` and revive on @mention
		const piRuntime2 = new MockWorkerRuntime('pi');
		const engine2 = new SwarmEngine({
			workspaceRoot: repo,
			storageDir,
			swarmId: 'demo',
			runtimes: new RuntimeRegistry([piRuntime2]),
			contextHub,
			enableStallMonitor: false,
		});
		await engine2.init();
		expect(engine2.getMember('worker-1')?.state).toBe('stopped');

		await engine2.postMessage({ author: 'user', text: '@worker-1 revive check' });
		await waitFor(() => piRuntime2.started.some((s) => s.sessionId === 'demo__worker-1'));
		expect(piRuntime2.started[0]?.resumeSessionRef).toBe('ref_demo__worker-1');
		await engine2.dispose();
	});

	it('isolates branch worktrees, guards unmerged kill, merges back cleanly, and exposes 13 swarm tools', async () => {
		const repo = await makeTempGitRepo();
		const piRuntime = new MockWorkerRuntime('pi', async (sessionId, _prompt, cwd) => {
			if (sessionId.endsWith('__builder')) {
				await fs.writeFile(path.join(cwd, 'swarm-feature.txt'), 'from isolated worktree\n', 'utf8');
				return '@coordinator [done] wrote swarm-feature.txt';
			}
			return '';
		});
		const codexRuntime = new MockWorkerRuntime('codex', () => 'codex direct answer');
		const runtimes = new RuntimeRegistry([piRuntime, codexRuntime]);
		const contextHub = new UnifiedContextHub({ workspaceRoot: repo });
		await contextHub.init();

		const engine = new SwarmEngine({
			workspaceRoot: repo,
			runtimes,
			contextHub,
			enableStallMonitor: false,
		});
		await engine.init();

		const { members } = await engine.addMember({
			name: 'builder',
			backend: 'pi',
			workspaceMode: 'branch',
			brief: 'create feature file',
		});
		expect(members[0]?.worktree?.status).toBe('active');
		await waitFor(() => engine.getMember('builder')?.turnCount === 1);

		// Kill without force must reject while worktree is unmerged
		await expect(engine.killMember({ name: 'builder' })).rejects.toThrow(/未合并/);

		// Merge worktree into main repo
		const merge = await engine.mergeMemberWorktree('builder');
		expect(merge.ok).toBe(true);
		expect(merge.filesChanged).toContain('swarm-feature.txt');
		expect(await fs.readFile(path.join(repo, 'swarm-feature.txt'), 'utf8')).toBe(
			'from isolated worktree\n',
		);

		// Now kill succeeds cleanly
		const killed = await engine.killMember({ name: 'builder' });
		expect(killed.state).toBe('killed');

		// Verify all 13 swarm tools
		const tools = makeSwarmTools({ swarm: engine, contextHub, runtimes });
		expect(tools.map((t) => t.name)).toEqual([
			'swarm_status',
			'swarm_add',
			'swarm_kill',
			'swarm_model',
			'board_post',
			'board_read',
			'board_wait',
			'context_hub_read',
			'context_hub_update',
			'call_codex',
			'call_gemini',
			'call_traex',
			'call_pi',
		]);

		const callCodex = tools.find((t) => t.name === 'call_codex')!;
		const res = (await callCodex.handler({ prompt: 'ping codex' })) as {
			ok: boolean;
			text: string;
		};
		expect(res.ok).toBe(true);
		expect(res.text).toBe('codex direct answer');

		await engine.dispose();
	});

	it('falls back to the next available backend when a turn fails with model_not_found', async () => {
		const repo = await makeTempGitRepo();
		const codexRuntime = new MockWorkerRuntime('codex');
		codexRuntime.sendPrompt = async () => ({
			status: 'failed',
			text: '',
			error:
				'{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \'gpt-6.3-astra\' model is not supported when using Codex with a ChatGPT account.","code":"model_not_found","subreason":"model_not_in_accessible_catalog"}}',
		});
		const traexRuntime = new MockWorkerRuntime('traex', () => '你好！我是 TraeX 协调器。');
		const runtimes = new RuntimeRegistry([codexRuntime, traexRuntime], ['codex', 'traex']);
		const contextHub = new UnifiedContextHub({ workspaceRoot: repo });
		await contextHub.init();

		const engine = new SwarmEngine({
			workspaceRoot: repo,
			coordinatorBackend: 'codex',
			runtimes,
			contextHub,
			enableStallMonitor: false,
		});
		await engine.init();

		await engine.postMessage({ author: 'user', text: '你好' });
		await waitFor(() =>
			engine
				.readBoard({ limit: 20 })
				.messages.some((m) => m.author === 'coordinator' && m.text.includes('TraeX')),
		);

		expect(engine.getMember('coordinator')?.backend).toBe('traex');
		expect(traexRuntime.prompts.length).toBe(1);
		await engine.dispose();
	});

	it('switches coordinator backend on user request and handles /swarm, /status, /clear commands', async () => {
		const repo = await makeTempGitRepo();
		const codexRuntime = new MockWorkerRuntime('codex', () => 'codex reply');
		const traexRuntime = new MockWorkerRuntime('traex', () => 'traex reply');
		const runtimes = new RuntimeRegistry([codexRuntime, traexRuntime], ['codex', 'traex']);
		const contextHub = new UnifiedContextHub({ workspaceRoot: repo });
		await contextHub.init();

		const engine = new SwarmEngine({
			workspaceRoot: repo,
			coordinatorBackend: 'codex',
			coordinatorModel: 'gpt-6-astra',
			runtimes,
			contextHub,
			enableStallMonitor: false,
		});
		await engine.init();

		// Switching backend via normal user post clears stale model from previous backend
		await engine.postMessage({ author: 'user', text: '切换到 traex', backend: 'traex' });
		await waitFor(() => traexRuntime.prompts.length >= 1);
		expect(engine.getMember('coordinator')?.backend).toBe('traex');
		expect(traexRuntime.started[0]?.model).toBeUndefined();

		// /swarm launches coder + verifier and sets title
		await engine.postMessage({ author: 'user', text: '/swarm 检查代码架构', backend: 'traex' });
		await waitFor(
			() =>
				engine.getMember('coder')?.turnCount === 1 &&
				engine.getMember('verifier')?.turnCount === 1 &&
				engine.getMember('coordinator')?.state === 'waiting' &&
				engine.getMember('coder')?.state === 'waiting' &&
				engine.getMember('verifier')?.state === 'waiting',
		);
		expect(engine.getStatus().session.title).toContain('检查代码架构');

		// /status posts summary without calling LLM
		const beforePrompts = traexRuntime.prompts.length;
		await engine.postMessage({ author: 'user', text: '/status' });
		expect(
			engine
				.readBoard({ limit: 20 })
				.messages.some((m) => m.author === 'system' && m.text.includes('coder')),
		).toBe(true);
		expect(traexRuntime.prompts.length).toBe(beforePrompts);

		// /clear resets board history
		await engine.postMessage({ author: 'user', text: '/clear' });
		expect(engine.readBoard({ limit: 20 }).messages).toHaveLength(0);

		await engine.dispose();
	});
});
