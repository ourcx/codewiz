import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
	isValidSwarmMemberName,
	parseBoardMentions,
	parseBoardSeqRefs,
	shouldWakeMember,
	type BoardPostRequest,
	type BoardReadQuery,
	type BoardWaitRequest,
	type SwarmAddRequest,
	type SwarmBackend,
	type SwarmChannel,
	type SwarmKillRequest,
	type SwarmMember,
	type SwarmMessage,
	type SwarmMessageKind,
	type SwarmSession,
	type SwarmSnapshot,
	type SwarmStatusResponse,
	type SwarmSwitchModelRequest,
} from '@codewiz/shared';
import type { UnifiedContextHub } from '../context/hub.js';
import type { RuntimeRegistry } from '../runtime/worker-runtime.js';
import { SwarmBoardStore } from './board-store.js';
import { createSwarmWorktree, discardSwarmWorktree, mergeSwarmWorktree } from './worktree.js';

export interface SwarmEngineOptions {
	workspaceRoot: string;
	storageDir?: string;
	swarmId?: string;
	title?: string;
	coordinatorBackend?: SwarmBackend;
	coordinatorModel?: string;
	runtimes: RuntimeRegistry;
	contextHub: UnifiedContextHub;
	stallCheckIntervalMs?: number;
	stallThresholdMs?: number;
	enableStallMonitor?: boolean;
	onBoardMessage?: (message: SwarmMessage) => void;
	onSnapshotChange?: (snapshot: SwarmSnapshot) => void;
	onMemberDelta?: (event: { member: string; delta: string }) => void;
	onSlashCommand?: (input: {
		command: string;
		args: string;
		channelId: string;
		backend?: SwarmBackend;
	}) => Promise<string | undefined>;
}

export class SwarmEngine {
	private session!: SwarmSession;
	private readonly channels = new Map<string, SwarmChannel>();
	private readonly roster = new Map<string, SwarmMember>();
	private readonly messages: SwarmMessage[] = [];
	private readonly activeTurns = new Set<string>();
	private readonly pendingWake = new Set<string>();
	private store?: SwarmBoardStore;
	private stallTimer?: ReturnType<typeof setInterval>;
	private readonly streamingDrafts = new Map<
		string,
		{
			id: string;
			channelId: string;
			author: string;
			text: string;
			timestamp: number;
		}
	>();
	private readonly deltaEmitTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private lastStallNudgeAt = 0;
	private initialized = false;

	public constructor(private readonly options: SwarmEngineOptions) {}

	public async init(): Promise<SwarmSnapshot> {
		if (this.initialized) {
			return this.getSnapshot();
		}
		this.initialized = true;

		const workspaceRoot = path.resolve(this.options.workspaceRoot);
		const workspaceKey = await fs.realpath(workspaceRoot).catch(() => workspaceRoot);
		const swarmId = this.options.swarmId ?? 'default';

		if (this.options.storageDir) {
			this.store = new SwarmBoardStore(this.options.storageDir, swarmId);
			const loaded = await this.store.load();
			if (loaded.rosterState) {
				this.session = loaded.rosterState.session;
				if (this.session.workspaceRoot !== workspaceRoot) {
					this.session.workspaceRoot = workspaceRoot;
					this.session.workspaceKey = workspaceKey;
				}
				for (const ch of loaded.rosterState.channels) {
					this.channels.set(ch.channelId, ch);
				}
				for (const member of loaded.rosterState.roster) {
					if (member.workspaceMode === 'inherit') {
						member.workspacePath = workspaceRoot;
					}
					this.roster.set(member.name, member);
				}
				this.messages.push(...loaded.messages);
				const maxSeq = this.messages[this.messages.length - 1]?.seq ?? 0;
				if (maxSeq > this.session.headSeq) {
					this.session.headSeq = maxSeq;
				}
			}
		}

		if (!this.session) {
			const now = Date.now();
			this.session = {
				swarmId,
				title: this.options.title ?? 'CodeWiz Swarm',
				workspaceRoot,
				workspaceKey,
				defaultChannelId: 'general',
				coordinatorName: 'coordinator',
				status: 'active',
				headSeq: 0,
				contextHubVersion: this.options.contextHub.getVersion(),
				createdAt: now,
				updatedAt: now,
			};
			this.channels.set('general', {
				channelId: 'general',
				swarmId,
				name: 'general',
				description: '全局蜂巢看板',
				members: ['coordinator'],
				createdAt: now,
			});
			this.roster.set('coordinator', {
				name: 'coordinator',
				role: 'coordinator',
				backend: this.options.coordinatorBackend ?? 'pi',
				model: this.options.coordinatorModel,
				state: 'waiting',
				workspaceMode: 'inherit',
				workspacePath: workspaceRoot,
				lastReadSeq: 0,
				lastContextVersion: 0,
				lastActivityAt: now,
				turnCount: 0,
			});
			await this.persistRoster();
		}

		if (this.options.enableStallMonitor !== false) {
			const interval = this.options.stallCheckIntervalMs ?? 30_000;
			this.stallTimer = setInterval(() => {
				void this.checkStall();
			}, interval);
			this.stallTimer.unref?.();
		}

		return this.getSnapshot();
	}

	public async setTitle(title: string): Promise<SwarmSession> {
		await this.init();
		const trimmed = title.trim();
		if (!trimmed) {
			throw new Error('Swarm 标题不能为空。');
		}
		this.session.title = trimmed;
		this.session.updatedAt = Date.now();
		await this.persistRoster();
		this.emitSnapshot();
		return structuredClone(this.session);
	}

	public async createChannel(input: {
		name: string;
		description?: string;
		members?: string[];
	}): Promise<SwarmChannel> {
		await this.init();
		const cleanName = input.name.trim().toLowerCase().replace(/^#/, '');
		if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(cleanName)) {
			throw new Error(`非法频道名：${input.name}`);
		}
		const existing = this.channels.get(cleanName);
		if (existing) {
			return structuredClone(existing);
		}
		const channel: SwarmChannel = {
			channelId: cleanName,
			swarmId: this.session.swarmId,
			name: cleanName,
			description: input.description?.trim(),
			members: [...new Set(['coordinator', ...(input.members ?? [])])],
			createdAt: Date.now(),
		};
		this.channels.set(cleanName, channel);
		await this.persistRoster();
		this.emitSnapshot();
		return structuredClone(channel);
	}

	public getStatus(): SwarmStatusResponse {
		return {
			session: structuredClone(this.session),
			channels: [...this.channels.values()].map((c) => structuredClone(c)),
			roster: [...this.roster.values()].map((m) => structuredClone(m)),
		};
	}

	public getSnapshot(recentLimit = 100): SwarmSnapshot {
		const recent = this.messages.slice(-recentLimit).map((m) => structuredClone(m));
		let syntheticSeq = this.session.headSeq;
		for (const draft of this.streamingDrafts.values()) {
			syntheticSeq += 1;
			recent.push({
				seq: syntheticSeq,
				channelId: draft.channelId,
				id: draft.id,
				author: draft.author,
				kind: 'post',
				text: draft.text || '正在思考并调度中…',
				mentions: [],
				refs: [],
				timestamp: draft.timestamp,
			});
		}
		return {
			...this.getStatus(),
			recentMessages: recent,
		};
	}

	public getMember(name: string): SwarmMember | undefined {
		const m = this.roster.get(name);
		return m ? structuredClone(m) : undefined;
	}

	public async addMember(
		req: SwarmAddRequest,
		callerName = 'coordinator',
	): Promise<{ members: SwarmMember[]; briefMessages: SwarmMessage[] }> {
		await this.init();
		const baseName = req.name.trim().toLowerCase();
		const role = req.role ?? 'worker';
		const backend = req.backend ?? 'pi';
		const workspaceMode =
			req.workspaceMode ?? (role === 'verifier' || role === 'monitor' ? 'inherit' : 'inherit');
		const channelId = req.channelId ?? this.session.defaultChannelId;
		if (!this.channels.has(channelId)) {
			await this.createChannel({ name: channelId });
		}

		// Determine single vs sharded group (<name>-1..k)
		const slices: Array<{ memberName: string; briefText: string }> = [];
		if (Array.isArray(req.tasks) && req.tasks.length > 0) {
			req.tasks.forEach((sliceTarget, idx) => {
				slices.push({
					memberName: `${baseName}-${idx + 1}`,
					briefText: `${req.brief.trim()}\n\n[分片目标]\n${sliceTarget.trim()}`,
				});
			});
		} else if (req.n && req.n > 1) {
			for (let idx = 1; idx <= req.n; idx++) {
				slices.push({
					memberName: `${baseName}-${idx}`,
					briefText: req.brief.trim(),
				});
			}
		} else {
			slices.push({
				memberName: baseName,
				briefText: req.brief.trim(),
			});
		}

		for (const slice of slices) {
			if (!isValidSwarmMemberName(slice.memberName)) {
				throw new Error(`非法成员名：${slice.memberName}`);
			}
			const existing = this.roster.get(slice.memberName);
			if (existing && existing.state !== 'killed') {
				throw new Error(`成员 ${slice.memberName} 已存在于蜂巢中。`);
			}
		}

		let forkedFrom: SwarmMember['forkedFrom'];
		if (req.forkFrom) {
			const source = this.roster.get(req.forkFrom);
			if (!source) {
				throw new Error(`找不到要 fork 的源成员：${req.forkFrom}`);
			}
			forkedFrom = {
				member: source.name,
				sessionRef: source.runtimeSessionRef,
				boardSeq: this.session.headSeq,
			};
		}

		const createdMembers: SwarmMember[] = [];
		const briefMessages: SwarmMessage[] = [];
		const now = Date.now();

		for (const slice of slices) {
			let worktree: SwarmMember['worktree'];
			let workspacePath = this.session.workspaceRoot;
			if (workspaceMode === 'share' || workspaceMode === 'branch') {
				worktree = await createSwarmWorktree(
					this.session.workspaceRoot,
					slice.memberName,
					workspaceMode,
				);
				workspacePath = worktree.path;
			}

			const member: SwarmMember = {
				name: slice.memberName,
				role,
				backend,
				model: req.model?.trim() || undefined,
				state: 'waiting',
				workspaceMode,
				workspacePath,
				worktree,
				parentName: callerName,
				forkedFrom,
				lastReadSeq: this.session.headSeq,
				lastContextVersion: 0,
				lastActivityAt: now,
				turnCount: 0,
			};
			this.roster.set(member.name, member);
			const ch = this.channels.get(channelId);
			if (ch && !ch.members.includes(member.name)) {
				ch.members.push(member.name);
			}
			createdMembers.push(structuredClone(member));
		}

		await this.syncWorktreesToContextHub();
		await this.persistRoster();

		// Post public brief(s) mentioning each new member — triggers doorbell wakeup automatically.
		for (const slice of slices) {
			const msg = await this.postMessage({
				channelId,
				author: callerName,
				kind: 'brief',
				text: `@${slice.memberName} ${slice.briefText}`,
			});
			briefMessages.push(msg);
		}

		return { members: createdMembers, briefMessages };
	}

	public async postMessage(req: BoardPostRequest): Promise<SwarmMessage> {
		await this.init();
		const text = req.text.trim();
		if (!text) {
			throw new Error('消息正文不能为空。');
		}
		const channelId = req.channelId ?? this.session.defaultChannelId;
		if (!this.channels.has(channelId)) {
			await this.createChannel({ name: channelId });
		}

		const seq = ++this.session.headSeq;
		const mentions = parseBoardMentions(text);
		const refs = parseBoardSeqRefs(text);
		const inferredKind: SwarmMessageKind = req.kind ?? (/\[done\]/i.test(text) ? 'done' : 'post');

		const message: SwarmMessage = {
			seq,
			channelId,
			id: `msg_${crypto.randomUUID().slice(0, 8)}`,
			author: req.author.trim() || 'user',
			kind: inferredKind,
			text,
			mentions,
			refs,
			taskId: req.taskId,
			artifacts: req.artifacts,
			timestamp: Date.now(),
		};

		this.messages.push(message);
		this.session.updatedAt = message.timestamp;
		const authorMember = this.roster.get(message.author);
		if (authorMember) {
			authorMember.lastPostSeq = seq;
			authorMember.lastActivityAt = message.timestamp;
		}

		await this.store?.appendMessage(message);
		await this.persistRoster();
		this.options.onBoardMessage?.(structuredClone(message));
		this.emitSnapshot();

		// Handle user slash commands (`/swarm`, `/add`, `/model`, `/status`, `/clear`, `/skydive`, `/browser`, `/screen`)
		if (message.author === 'user' && text.startsWith('/')) {
			const handled = await this.handleSlashCommand(message, req.backend);
			if (handled) {
				return structuredClone(message);
			}
		}

		// Doorbell routing: wake targeted waiting/stopped members.
		// When the user posts directly without explicit @mention, wake the coordinator by default.
		const wokeMembers = new Set<string>();
		for (const member of this.roster.values()) {
			if (shouldWakeMember(member, message)) {
				wokeMembers.add(member.name);
			}
		}
		if (message.author === 'user' && message.mentions.length === 0) {
			const coordinator = this.roster.get(this.session.coordinatorName);
			if (coordinator && coordinator.state !== 'killed') {
				if (req.backend && coordinator.backend !== req.backend) {
					await this.options.runtimes
						.get(coordinator.backend)
						?.disposeSession(this.runtimeSessionId(coordinator))
						.catch(() => undefined);
					coordinator.backend = req.backend;
					coordinator.model = undefined;
					coordinator.runtimeSessionRef = undefined;
					await this.persistRoster();
					this.emitSnapshot();
				}
				wokeMembers.add(coordinator.name);
			}
		}
		for (const name of wokeMembers) {
			this.scheduleWake(name);
		}

		return structuredClone(message);
	}

	public async clearBoard(): Promise<void> {
		await this.init();
		this.messages.length = 0;
		this.session.headSeq = 0;
		this.session.updatedAt = Date.now();
		for (const member of this.roster.values()) {
			if (member.state !== 'killed') {
				await this.options.runtimes
					.get(member.backend)
					?.disposeSession(this.runtimeSessionId(member))
					.catch(() => undefined);
				member.lastReadSeq = 0;
				member.lastPostSeq = undefined;
				member.runtimeSessionRef = undefined;
				member.turnCount = 0;
				member.state = 'waiting';
			}
		}
		await this.store?.clearBoard();
		await this.persistRoster();
		this.emitSnapshot();
	}

	private async handleSlashCommand(
		message: SwarmMessage,
		preferredBackend?: SwarmBackend,
	): Promise<boolean> {
		const match = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(message.text.trim());
		if (!match) {
			return false;
		}
		const command = match[1]!.toLowerCase();
		const args = (match[2] ?? '').trim();
		const channelId = message.channelId;

		const postSystem = async (body: string) => {
			await this.postMessage({
				channelId,
				author: 'system',
				kind: 'system',
				text: body,
			});
		};

		if (command === 'help') {
			await postSystem(
				[
					'可用蜂巢与工具指令：',
					'- `/swarm <任务目标>`：设置蜂巢主题、拉起协作团队（Coder + Verifier）并由 Coordinator 统一调度',
					'- `/add <名称> [pi|codex|traex|gemini] <任务>`：新增一名蜂巢成员并立即唤醒执行',
					'- `/model <pi|codex|traex|gemini> [模型名]`：切换 Coordinator 的底层引擎与模型',
					'- `/skydive [start|observe|agent|human|stop]`：启动/切换/停止 Skydive 实时控屏',
					'- `/browser <URL>`：使用内置 Browser Use 打开网页并抓取结构化快照',
					'- `/screen`：使用内置 Computer Use 截取当前屏幕画面',
					'- `/status`：查看当前蜂巢成员、引擎模型与内置工具状态',
					'- `/clear`：清空当前对话与看板记录',
				].join('\n'),
			);
			return true;
		}

		if (command === 'clear' || command === 'reset') {
			await this.clearBoard();
			return true;
		}

		if (command === 'model') {
			const parts = args.split(/\s+/).filter(Boolean);
			const rawBackend = parts[0]?.toLowerCase();
			const validBackends: SwarmBackend[] = ['pi', 'codex', 'traex', 'gemini'];
			if (!rawBackend || !validBackends.includes(rawBackend as SwarmBackend)) {
				await postSystem('用法：`/model <pi|codex|traex|gemini> [模型名]`');
				return true;
			}
			const nextBackend = rawBackend as SwarmBackend;
			const nextModel = parts[1] ?? '';
			await this.switchModel({
				name: this.session.coordinatorName,
				backend: nextBackend,
				model: nextModel,
				reason: '用户 /model 指令切换',
			});
			return true;
		}

		if (command === 'add') {
			const parts = args.split(/\s+/).filter(Boolean);
			const memberName = parts[0]?.toLowerCase();
			if (!memberName) {
				await postSystem('用法：`/add <成员名> [pi|codex|traex|gemini] <任务描述>`');
				return true;
			}
			const validBackends: SwarmBackend[] = ['pi', 'codex', 'traex', 'gemini'];
			let backend: SwarmBackend =
				preferredBackend ?? this.roster.get(this.session.coordinatorName)?.backend ?? 'codex';
			let briefParts = parts.slice(1);
			if (briefParts[0] && validBackends.includes(briefParts[0].toLowerCase() as SwarmBackend)) {
				backend = briefParts[0].toLowerCase() as SwarmBackend;
				briefParts = briefParts.slice(1);
			}
			const brief =
				briefParts.join(' ').trim() ||
				`协作完成当前项目任务，完成后向 @${this.session.coordinatorName} 汇报 [done]。`;
			try {
				const role =
					memberName.includes('verif') || memberName.includes('review') ? 'verifier' : 'worker';
				await this.addMember({
					name: memberName,
					role,
					backend,
					workspaceMode: 'inherit',
					channelId,
					brief,
				});
			} catch (error) {
				await postSystem(`新增成员失败：${error instanceof Error ? error.message : String(error)}`);
			}
			return true;
		}

		if (command === 'swarm') {
			const goal = args || '分析当前项目结构、排查潜在问题并给出可执行方案';
			const coordinator = this.roster.get(this.session.coordinatorName);
			const chosenBackend = preferredBackend ?? coordinator?.backend ?? 'codex';
			if (coordinator && coordinator.backend !== chosenBackend) {
				await this.options.runtimes
					.get(coordinator.backend)
					?.disposeSession(this.runtimeSessionId(coordinator))
					.catch(() => undefined);
				coordinator.backend = chosenBackend;
				coordinator.model = undefined;
				coordinator.runtimeSessionRef = undefined;
			}
			const shortTitle = goal.replace(/\s+/g, ' ').slice(0, 32);
			await this.setTitle(shortTitle);

			const liveWorkers = [...this.roster.values()].filter(
				(m) => m.name !== this.session.coordinatorName && m.state !== 'killed',
			);
			const spawnedNames: string[] = [];
			if (liveWorkers.length === 0) {
				try {
					await this.addMember({
						name: 'coder',
						role: 'worker',
						backend: chosenBackend,
						workspaceMode: 'inherit',
						channelId,
						brief: `蜂巢任务目标：${goal}\n请聚焦核心调研/实现并给出可验证的改动与结论，完成后向 @${this.session.coordinatorName} 汇报 [done]。`,
					});
					spawnedNames.push('coder');
				} catch {
					// Ignore if already exists
				}
				try {
					await this.addMember({
						name: 'verifier',
						role: 'verifier',
						backend: chosenBackend,
						workspaceMode: 'inherit',
						channelId,
						brief: `蜂巢独立验收目标：${goal}\n请以只读视角核查风险、边界条件与证据，完成后向 @${this.session.coordinatorName} 汇报 [done]。`,
					});
					spawnedNames.push('verifier');
				} catch {
					// Ignore if already exists
				}
			}
			await postSystem(
				spawnedNames.length > 0
					? `蜂巢已启动「${shortTitle}」：已拉起 ${spawnedNames.join('、')} 并唤醒 Coordinator 统一调度。`
					: `蜂巢任务已更新「${shortTitle}」：已唤醒现有团队协同执行。`,
			);
			if (liveWorkers.length > 0) {
				for (const worker of liveWorkers) {
					this.scheduleWake(worker.name);
				}
			}
			if (coordinator && coordinator.state !== 'killed') {
				this.scheduleWake(coordinator.name);
			}
			return true;
		}

		if (command === 'status') {
			const lines = [
				`蜂巢「${this.session.title}」 · 消息 #${this.session.headSeq} · 成员 ${this.roster.size}`,
				...[...this.roster.values()].map(
					(m) =>
						`- ${m.name} (${m.role}) · ${m.backend}${m.model ? ` / ${m.model}` : ''} · ${m.state} · turns=${m.turnCount}`,
				),
			];
			const extra = await this.options.onSlashCommand?.({
				command,
				args,
				channelId,
				backend: preferredBackend,
			});
			if (extra) {
				lines.push(extra);
			}
			await postSystem(lines.join('\n'));
			return true;
		}

		if (command === 'skydive' || command === 'browser' || command === 'screen') {
			const extra = await this.options.onSlashCommand?.({
				command,
				args,
				channelId,
				backend: preferredBackend,
			});
			await postSystem(extra || `指令 /${command} 已执行。`);
			return true;
		}

		return false;
	}

	public readBoard(query: BoardReadQuery = {}): { messages: SwarmMessage[]; head: number } {
		if (Array.isArray(query.seqs) && query.seqs.length > 0) {
			const wanted = new Set(query.seqs);
			const matched = this.messages.filter((m) => wanted.has(m.seq));
			return { messages: matched.map((m) => structuredClone(m)), head: this.session.headSeq };
		}

		let filtered = this.messages;
		if (query.channelId) {
			filtered = filtered.filter((m) => m.channelId === query.channelId);
		}
		const limit = Math.max(1, Math.min(query.limit ?? 20, 200));
		if (typeof query.since === 'number') {
			const after = filtered.filter((m) => m.seq > query.since!).slice(0, limit);
			return { messages: after.map((m) => structuredClone(m)), head: this.session.headSeq };
		}
		return {
			messages: filtered.slice(-limit).map((m) => structuredClone(m)),
			head: this.session.headSeq,
		};
	}

	public async waitBoard(req: BoardWaitRequest): Promise<{
		parked: boolean;
		immediateMessages: SwarmMessage[];
		head: number;
	}> {
		await this.init();
		const member = this.roster.get(req.memberName);
		if (!member) {
			throw new Error(`找不到成员：${req.memberName}`);
		}
		if (member.state === 'killed') {
			throw new Error(`成员 ${req.memberName} 已终止。`);
		}
		const mentionsOnly = req.mentionsOnly ?? true;
		member.lastReadSeq = Math.max(member.lastReadSeq, req.since);
		member.parkedOn = {
			since: req.since,
			mentionsOnly,
			parkedAt: Date.now(),
		};

		// Check if any matching message arrived while the member was working
		const immediate = this.messages.filter((msg) =>
			shouldWakeMember(
				{ name: member.name, state: 'waiting', lastReadSeq: req.since, parkedOn: member.parkedOn },
				msg,
			),
		);
		if (immediate.length > 0) {
			member.parkedOn = undefined;
			member.lastReadSeq = this.session.headSeq;
			await this.persistRoster();
			return {
				parked: false,
				immediateMessages: immediate.map((m) => structuredClone(m)),
				head: this.session.headSeq,
			};
		}

		member.state = 'waiting';
		await this.persistRoster();
		this.emitSnapshot();
		return { parked: true, immediateMessages: [], head: this.session.headSeq };
	}

	public async switchModel(req: SwarmSwitchModelRequest): Promise<SwarmMember[]> {
		await this.init();
		const targetName = req.name?.trim() || this.session.coordinatorName;
		const targets =
			targetName === 'all'
				? [...this.roster.values()].filter((m) => m.state !== 'killed')
				: [...this.roster.values()].filter(
						(m) =>
							m.state !== 'killed' &&
							(m.name === targetName ||
								(m.name.startsWith(`${targetName}-`) &&
									/^[0-9]+$/.test(m.name.slice(targetName.length + 1)))),
					);
		if (targets.length === 0) {
			throw new Error(`找不到可切换模型的活跃成员：${targetName}`);
		}

		for (const member of targets) {
			if (req.backend && req.backend !== member.backend) {
				await this.options.runtimes
					.get(member.backend)
					?.disposeSession(this.runtimeSessionId(member));
				member.backend = req.backend;
				member.runtimeSessionRef = undefined;
			}
			if (req.model !== undefined) {
				member.model = req.model.trim() || undefined;
				if (member.model) {
					const runtime = this.options.runtimes.get(member.backend);
					await runtime
						?.switchModel(this.runtimeSessionId(member), member.model)
						.catch(() => undefined);
				}
			}
			member.lastActivityAt = Date.now();
		}

		await this.persistRoster();
		this.emitSnapshot();
		await this.postMessage({
			author: 'system',
			kind: 'system',
			text: `已切换 ${targets.map((m) => m.name).join(', ')} 的模型配置（backend=${req.backend ?? '不变'}, model=${req.model ?? '默认'}）${req.reason ? `：${req.reason}` : ''}`,
		});

		return targets.map((m) => structuredClone(m));
	}

	public async mergeMemberWorktree(name: string): Promise<{
		ok: boolean;
		filesChanged: string[];
		error?: string;
	}> {
		await this.init();
		const member = this.roster.get(name);
		if (!member?.worktree) {
			throw new Error(`成员 ${name} 没有隔离 Worktree。`);
		}
		if (member.worktree.status === 'merged') {
			return { ok: true, filesChanged: [] };
		}
		const result = await mergeSwarmWorktree(member.worktree);
		if (result.ok) {
			member.worktree.status = 'merged';
			member.worktree.mergedAt = Date.now();
			member.worktree.mergeError = undefined;
		} else {
			member.worktree.status = 'conflict';
			member.worktree.mergeError = result.error;
		}
		await this.syncWorktreesToContextHub();
		await this.persistRoster();
		this.emitSnapshot();
		return result;
	}

	public async discardMemberWorktree(name: string): Promise<void> {
		await this.init();
		const member = this.roster.get(name);
		if (!member?.worktree) {
			throw new Error(`成员 ${name} 没有隔离 Worktree。`);
		}
		await discardSwarmWorktree(member.worktree);
		member.worktree.status = 'discarded';
		await this.syncWorktreesToContextHub();
		await this.persistRoster();
		this.emitSnapshot();
	}

	public async killMember(req: SwarmKillRequest): Promise<SwarmMember> {
		await this.init();
		const member = this.roster.get(req.name);
		if (!member) {
			throw new Error(`找不到成员：${req.name}`);
		}
		if (member.name === this.session.coordinatorName) {
			throw new Error('不能终止 coordinator。');
		}
		if (member.worktree?.status === 'active' && !req.force) {
			throw new Error(
				`成员 ${member.name} 仍有未合并的隔离 Worktree（${member.worktree.branch}），请先 merge 或 discard，或传入 force=true 强制清理。`,
			);
		}

		const runtime = this.options.runtimes.get(member.backend);
		await runtime?.disposeSession(this.runtimeSessionId(member)).catch(() => undefined);

		if (
			member.worktree &&
			member.worktree.status !== 'merged' &&
			member.worktree.status !== 'discarded'
		) {
			await discardSwarmWorktree(member.worktree).catch(() => undefined);
			member.worktree.status = 'discarded';
		}

		member.state = 'killed';
		member.parkedOn = undefined;
		member.lastActivityAt = Date.now();
		this.pendingWake.delete(member.name);

		await this.syncWorktreesToContextHub();
		await this.persistRoster();
		this.emitSnapshot();
		return structuredClone(member);
	}

	/**
	 * Built-in zero-LLM StallMonitor check.
	 * Detects either:
	 * 1. A member stuck in `working` beyond `stallThresholdMs` with no activity, or
	 * 2. Unfinished briefs where every non-killed member is idle (`waiting`) beyond `stallThresholdMs`.
	 */
	public async checkStall(now = Date.now()): Promise<SwarmMessage | undefined> {
		const thresholdMs = this.options.stallThresholdMs ?? 180_000;
		if (now - this.lastStallNudgeAt < thresholdMs) {
			return undefined;
		}
		const liveMembers = [...this.roster.values()].filter((m) => m.state !== 'killed');
		if (liveMembers.length === 0) {
			return undefined;
		}

		// Case 1: stuck working member
		const stuckWorking = liveMembers.find(
			(m) => m.state === 'working' && now - m.lastActivityAt >= thresholdMs,
		);
		if (stuckWorking) {
			this.lastStallNudgeAt = now;
			return this.postMessage({
				author: 'stall-monitor',
				kind: 'stall_nudge',
				text: `@${stuckWorking.name} 检测到超过 ${Math.round(thresholdMs / 1000)}s 无新进展，请回报当前状态或向 @${this.session.coordinatorName} 说明阻塞。`,
			});
		}

		// Case 2: whole swarm idle with unclosed briefs
		const hasOpenBrief = this.hasOpenBrief();
		const allIdle = liveMembers.every(
			(m) =>
				(m.state === 'waiting' || m.state === 'stopped') && now - m.lastActivityAt >= thresholdMs,
		);
		if (hasOpenBrief && allIdle) {
			this.lastStallNudgeAt = now;
			return this.postMessage({
				author: 'stall-monitor',
				kind: 'stall_nudge',
				text: `@${this.session.coordinatorName} 全员已静默超过 ${Math.round(thresholdMs / 1000)}s 且仍有未完成的任务指派，请核查进度并推进下一步。`,
			});
		}
		return undefined;
	}

	public async dispose(): Promise<void> {
		if (this.stallTimer) {
			clearInterval(this.stallTimer);
			this.stallTimer = undefined;
		}
		await this.persistRoster();
	}

	private hasOpenBrief(): boolean {
		const briefedWorkers = new Set<string>();
		const doneWorkers = new Set<string>();
		for (const msg of this.messages) {
			if (msg.kind === 'brief') {
				for (const target of msg.mentions) {
					if (target !== 'all' && target !== this.session.coordinatorName) {
						briefedWorkers.add(target);
					}
				}
			}
			if (msg.kind === 'done') {
				doneWorkers.add(msg.author);
			}
		}
		for (const worker of briefedWorkers) {
			const member = this.roster.get(worker);
			if (member && member.state !== 'killed' && !doneWorkers.has(worker)) {
				return true;
			}
		}
		return false;
	}

	private scheduleWake(memberName: string): void {
		if (this.activeTurns.has(memberName)) {
			this.pendingWake.add(memberName);
			return;
		}
		this.activeTurns.add(memberName);
		void this.runMemberTurn(memberName).finally(() => {
			this.activeTurns.delete(memberName);
			if (this.pendingWake.has(memberName)) {
				this.pendingWake.delete(memberName);
				const member = this.roster.get(memberName);
				if (member && member.state !== 'killed') {
					this.scheduleWake(memberName);
				}
			}
		});
	}

	private async runMemberTurn(memberName: string): Promise<void> {
		const member = this.roster.get(memberName);
		if (!member || member.state === 'killed') {
			return;
		}

		const deltaMessages = this.messages.filter((m) => m.seq > member.lastReadSeq);
		if (deltaMessages.length === 0) {
			return;
		}

		const prevState = member.state;
		const replyChannelId =
			deltaMessages[deltaMessages.length - 1]?.channelId ?? this.session.defaultChannelId;
		member.state = 'working';
		member.parkedOn = undefined;
		member.lastActivityAt = Date.now();
		this.streamingDrafts.set(member.name, {
			id: `stream_${member.name}_${member.lastActivityAt}`,
			channelId: replyChannelId,
			author: member.name,
			text: '',
			timestamp: member.lastActivityAt,
		});
		await this.persistRoster();
		this.emitSnapshot();

		const sessionId = this.runtimeSessionId(member);
		const clearDraft = () => {
			const timer = this.deltaEmitTimers.get(member.name);
			if (timer) {
				clearTimeout(timer);
				this.deltaEmitTimers.delete(member.name);
			}
			this.streamingDrafts.delete(member.name);
		};
		const triedBackends = new Set<SwarmBackend>();
		let preferredBackend: SwarmBackend = member.backend;
		let lastErrorMessage = '';

		try {
			while (true) {
				const { runtime, fallbackFrom } = await this.options.runtimes.resolveAvailable(
					preferredBackend,
					true,
					triedBackends,
				);
				triedBackends.add(runtime.id);
				const switchedBackend = runtime.id !== member.backend;
				if (fallbackFrom || switchedBackend) {
					const prevBackend = fallbackFrom ?? member.backend;
					member.backend = runtime.id;
					member.runtimeSessionRef = undefined;
					member.model = undefined;
					await this.postMessage({
						channelId: replyChannelId,
						author: 'system',
						kind: 'system',
						text: `${prevBackend} 当前未就绪，已自动切换 ${member.name} 至 ${runtime.id} 继续执行。`,
					});
				}

				const contextProjection = this.options.contextHub.projectForBackend(
					member.backend,
					member.lastContextVersion,
				);

				let result: {
					status: 'completed' | 'failed' | 'cancelled';
					text: string;
					error?: string;
					sessionRef?: string;
				};
				try {
					// Start / resume / fork runtime session if first turn, revived from stopped, or switched backend
					if (
						member.turnCount === 0 ||
						prevState === 'stopped' ||
						!member.runtimeSessionRef ||
						switchedBackend
					) {
						const handle =
							member.turnCount === 0 &&
							!switchedBackend &&
							member.forkedFrom?.sessionRef &&
							runtime.forkSession
								? await runtime.forkSession(member.forkedFrom.sessionRef, {
										sessionId,
										cwd: member.workspacePath,
										model: member.model,
										readonly:
											member.role === 'coordinator' ||
											member.role === 'verifier' ||
											member.role === 'monitor',
										sessionName: `${this.session.swarmId}:${member.name}`,
										systemPromptAppend: this.buildSystemAppend(member, contextProjection),
									})
								: await runtime.startSession({
										sessionId,
										cwd: member.workspacePath,
										model: member.model,
										readonly:
											member.role === 'coordinator' ||
											member.role === 'verifier' ||
											member.role === 'monitor',
										resumeSessionRef: switchedBackend ? undefined : member.runtimeSessionRef,
										sessionName: `${this.session.swarmId}:${member.name}`,
										systemPromptAppend: this.buildSystemAppend(member, contextProjection),
									});
						if (handle.sessionRef) {
							member.runtimeSessionRef = handle.sessionRef;
						}
						if (handle.model) {
							member.model = handle.model;
						}
					}

					const prompt = this.buildDeltaPrompt(member, deltaMessages, contextProjection);
					member.lastReadSeq = this.session.headSeq;
					member.lastContextVersion = this.options.contextHub.getVersion();

					result = await runtime.sendPrompt(sessionId, prompt, {
						onSessionRef: (ref) => {
							member.runtimeSessionRef = ref;
						},
						onTextDelta: (delta) => {
							member.lastActivityAt = Date.now();
							const draft = this.streamingDrafts.get(member.name);
							if (draft) {
								draft.text += delta;
								if (!this.deltaEmitTimers.has(member.name)) {
									const timer = setTimeout(() => {
										this.deltaEmitTimers.delete(member.name);
										this.emitSnapshot();
									}, 120);
									this.deltaEmitTimers.set(member.name, timer);
								}
							}
							this.options.onMemberDelta?.({ member: member.name, delta });
						},
					});
				} catch (turnErr) {
					result = {
						status: 'failed',
						text: '',
						error: turnErr instanceof Error ? turnErr.message : String(turnErr),
					};
				}

				if (
					result.status === 'failed' &&
					result.error &&
					this.isFallbackableTurnError(result.error)
				) {
					lastErrorMessage = this.formatRuntimeError(result.error);
					await runtime.disposeSession(sessionId).catch(() => undefined);
					member.runtimeSessionRef = undefined;
					const draft = this.streamingDrafts.get(member.name);
					if (draft) {
						draft.text = '';
					}
					preferredBackend = runtime.id;
					// Check whether another backend is available before retrying
					try {
						await this.options.runtimes.resolveAvailable(preferredBackend, true, triedBackends);
						continue;
					} catch {
						// No more fallback backends; fall through to report error cleanly
					}
				}

				clearDraft();

				if (result.status === 'completed' && result.sessionRef) {
					member.runtimeSessionRef = result.sessionRef;
				} else if (
					result.status === 'failed' &&
					result.error &&
					this.isFallbackableTurnError(result.error)
				) {
					member.runtimeSessionRef = undefined;
				}
				member.turnCount += 1;
				member.lastActivityAt = Date.now();

				if (!this.isKilled(memberName)) {
					member.state = 'waiting';
					await this.persistRoster();
					this.emitSnapshot();
				}

				// If runtime returned non-empty assistant text and did not post directly via board tool, mirror reply to board
				if (result.status === 'completed' && result.text.trim()) {
					const alreadyPostedInTurn =
						member.lastPostSeq !== undefined &&
						member.lastPostSeq > deltaMessages[deltaMessages.length - 1]!.seq;
					if (!alreadyPostedInTurn) {
						await this.postMessage({
							channelId: replyChannelId,
							author: member.name,
							text: result.text.trim(),
						});
					}
				} else if (result.status === 'failed' && (result.error || lastErrorMessage)) {
					await this.postMessage({
						channelId: replyChannelId,
						author: member.name,
						kind: 'blocker',
						text: `执行异常：${this.formatRuntimeError(result.error ?? lastErrorMessage)}`,
					});
				}
				break;
			}
		} catch (error) {
			clearDraft();
			const msg = this.formatRuntimeError(error instanceof Error ? error.message : String(error));
			member.lastActivityAt = Date.now();
			if (!this.isKilled(memberName)) {
				member.state = 'waiting';
				await this.persistRoster();
				this.emitSnapshot();
			}
			await this.postMessage({
				channelId: replyChannelId,
				author: 'system',
				kind: 'blocker',
				text: `唤醒 ${member.name} 失败：${msg}`,
			});
		}
	}

	private isFallbackableTurnError(errorText: string): boolean {
		return /model_not_found|model_not_in_accessible_catalog|model.+not supported|unsupported model|unauthorized|invalid_api_key|not logged in|authentication|app-server 退出|找不到活跃/i.test(
			errorText,
		);
	}

	private formatRuntimeError(raw: string): string {
		const trimmed = raw.trim();
		const jsonStart = trimmed.indexOf('{');
		if (jsonStart >= 0) {
			try {
				const parsed = JSON.parse(trimmed.slice(jsonStart)) as {
					error?: { message?: string; code?: string };
					message?: string;
				};
				const msg = parsed?.error?.message ?? parsed?.message;
				if (msg) {
					return msg;
				}
			} catch {
				// Not valid JSON; return original string
			}
		}
		return trimmed;
	}

	private isKilled(name: string): boolean {
		return this.roster.get(name)?.state === 'killed';
	}

	private runtimeSessionId(member: SwarmMember): string {
		return `${this.session.swarmId}__${member.name}`;
	}

	private buildSystemAppend(member: SwarmMember, contextProjection: string): string {
		const parts = [
			`你是 CodeWiz Swarm 成员 "${member.name}"（角色: ${member.role}, 工作目录: ${member.workspacePath}）。`,
			member.role === 'coordinator'
				? '你专注任务拆分、进度协调、@mention 唤醒与结果集成，不直接修改业务代码。'
				: member.role === 'verifier'
					? '你是独立只读验收者，核查改动证据并向作者反馈或向 @coordinator 汇报 [done]。'
					: '完成指派目标并在完成后用 @coordinator [done] 汇报结果与验证证据。',
		];
		if (member.forkedFrom) {
			parts.push(
				`你的上下文从成员 ${member.forkedFrom.member}（看板 #${member.forkedFrom.boardSeq}）热分叉而来。`,
			);
		}
		if (contextProjection) {
			parts.push(contextProjection);
		}
		return parts.join('\n\n');
	}

	private buildDeltaPrompt(
		member: SwarmMember,
		deltaMessages: SwarmMessage[],
		contextProjection: string,
	): string {
		const referencedSeqs = new Set<number>();
		for (const msg of deltaMessages) {
			for (const ref of msg.refs) {
				if (!deltaMessages.some((d) => d.seq === ref)) {
					referencedSeqs.add(ref);
				}
			}
		}

		const sections: string[] = [];
		if (contextProjection && member.turnCount > 0) {
			sections.push(`# 上下文中心增量更新\n${contextProjection}`);
		}
		if (referencedSeqs.size > 0) {
			const resolvedRefs = this.messages
				.filter((m) => referencedSeqs.has(m.seq))
				.map((m) => `#${m.seq} [${m.author}]: ${m.text.slice(0, 1_500)}`);
			if (resolvedRefs.length > 0) {
				sections.push(`# 引用的历史看板消息\n${resolvedRefs.join('\n')}`);
			}
		}
		sections.push(
			`# 新到达看板消息（since #${member.lastReadSeq}）\n${deltaMessages
				.map((m) => `#${m.seq} [#${m.channelId} | ${m.author} | ${m.kind}]: ${m.text}`)
				.join('\n')}`,
		);
		return sections.join('\n\n');
	}

	private async syncWorktreesToContextHub(): Promise<void> {
		const activeWorktrees = [...this.roster.values()]
			.filter((m) => m.worktree?.status === 'active')
			.map((m) => ({
				member: m.name,
				path: m.worktree!.path,
				branch: m.worktree!.branch,
			}));
		await this.options.contextHub.setActiveWorktrees(activeWorktrees);
		this.session.contextHubVersion = this.options.contextHub.getVersion();
	}

	private async persistRoster(): Promise<void> {
		await this.store?.saveRoster(
			this.session,
			[...this.channels.values()],
			[...this.roster.values()],
		);
	}

	private emitSnapshot(): void {
		this.options.onSnapshotChange?.(this.getSnapshot());
	}
}
