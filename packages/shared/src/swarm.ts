export type SwarmBackend = 'pi' | 'codex' | 'gemini' | 'traex';

export type SwarmRole = 'coordinator' | 'worker' | 'verifier' | 'monitor';

export type SwarmMemberState = 'waiting' | 'working' | 'stopped' | 'killed';

export type SwarmWorkspaceMode = 'inherit' | 'share' | 'branch';

export type SwarmSessionStatus = 'active' | 'paused' | 'archived';

export type SwarmMessageKind =
	'brief' | 'post' | 'done' | 'question' | 'blocker' | 'system' | 'stall_nudge';

export interface SwarmSession {
	swarmId: string;
	title: string;
	workspaceRoot: string;
	workspaceKey: string;
	defaultChannelId: string;
	coordinatorName: string;
	monitorName?: string;
	status: SwarmSessionStatus;
	headSeq: number;
	contextHubVersion: number;
	createdAt: number;
	updatedAt: number;
}

export interface SwarmChannel {
	channelId: string;
	swarmId: string;
	name: string;
	description?: string;
	members: string[];
	createdAt: number;
}

export interface SwarmMessageArtifacts {
	diffRef?: string;
	changedFiles?: string[];
	worktreeBranch?: string;
	artifactIds?: string[];
}

export interface SwarmMessage {
	seq: number;
	channelId: string;
	id: string;
	author: string;
	kind: SwarmMessageKind;
	text: string;
	mentions: string[];
	refs: number[];
	taskId?: string;
	artifacts?: SwarmMessageArtifacts;
	timestamp: number;
}

export interface SwarmWorktreeRef {
	mainWorkspaceRoot: string;
	path: string;
	branch: string;
	baseCommit?: string;
	status: 'active' | 'merged' | 'conflict' | 'discarded';
	mergedAt?: number;
	mergeError?: string;
}

export interface SwarmForkSource {
	member: string;
	sessionRef?: string;
	boardSeq: number;
}

export interface SwarmParkingState {
	since: number;
	mentionsOnly: boolean;
	parkedAt: number;
}

export interface SwarmMember {
	name: string;
	role: SwarmRole;
	backend: SwarmBackend;
	model?: string;
	state: SwarmMemberState;
	workspaceMode: SwarmWorkspaceMode;
	workspacePath: string;
	worktree?: SwarmWorktreeRef;
	parentName?: string;
	forkedFrom?: SwarmForkSource;
	lastReadSeq: number;
	parkedOn?: SwarmParkingState;
	lastContextVersion: number;
	runtimeSessionRef?: string;
	currentTaskId?: string;
	lastActivityAt: number;
	lastPostSeq?: number;
	turnCount: number;
}

export interface SwarmSnapshot {
	session: SwarmSession;
	channels: SwarmChannel[];
	roster: SwarmMember[];
	recentMessages: SwarmMessage[];
}

export interface SwarmAddRequest {
	name: string;
	role?: SwarmRole;
	backend?: SwarmBackend;
	model?: string;
	brief: string;
	channelId?: string;
	workspaceMode?: SwarmWorkspaceMode;
	forkFrom?: string;
	n?: number;
	tasks?: string[];
}

export interface SwarmKillRequest {
	name: string;
	force?: boolean;
}

export interface SwarmSwitchModelRequest {
	name?: string;
	backend?: SwarmBackend;
	model?: string;
	reason?: string;
}

export interface BoardPostRequest {
	channelId?: string;
	author: string;
	text: string;
	kind?: SwarmMessageKind;
	backend?: SwarmBackend;
	taskId?: string;
	artifacts?: SwarmMessageArtifacts;
}

export interface BoardReadQuery {
	channelId?: string;
	since?: number;
	seqs?: number[];
	limit?: number;
}

export interface BoardWaitRequest {
	memberName: string;
	since: number;
	mentionsOnly?: boolean;
}

export interface SwarmStatusResponse {
	session: SwarmSession;
	roster: SwarmMember[];
	channels: SwarmChannel[];
}

const RESERVED_MEMBER_NAMES = new Set(['all', 'user', 'system']);
const MEMBER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const MENTION_PATTERN = /(?:^|[\s(（[【])@([a-z0-9][a-z0-9_-]{0,23}|all|user)\b/gi;
const SEQ_REF_PATTERN = /(?:^|[\s(（[【])#([1-9][0-9]*)\b/g;

export function isValidSwarmMemberName(name: string): boolean {
	if (!MEMBER_NAME_PATTERN.test(name)) {
		return false;
	}
	if (RESERVED_MEMBER_NAMES.has(name) || name.startsWith('coordinator-')) {
		return false;
	}
	return true;
}

export function parseBoardMentions(text: string): string[] {
	const found = new Set<string>();
	for (const match of text.matchAll(MENTION_PATTERN)) {
		const target = match[1]?.toLowerCase();
		if (target) {
			found.add(target);
		}
	}
	return [...found];
}

export function parseBoardSeqRefs(text: string): number[] {
	const found = new Set<number>();
	for (const match of text.matchAll(SEQ_REF_PATTERN)) {
		const seq = Number.parseInt(match[1] ?? '', 10);
		if (Number.isInteger(seq) && seq > 0) {
			found.add(seq);
		}
	}
	return [...found].sort((a, b) => a - b);
}

/**
 * Determine whether a newly posted board message should wake a swarm member.
 * Mirrors the doorbell model:
 * - killed / working / self-authored messages do not trigger wakeups;
 * - waiting or stopped members wake on exact @name, sharded @prefix (e.g. @worker -> worker-1), @all,
 *   or any message when parked with mentionsOnly=false.
 */
export function shouldWakeMember(
	member: Pick<SwarmMember, 'name' | 'state' | 'lastReadSeq' | 'parkedOn'>,
	message: Pick<SwarmMessage, 'seq' | 'author' | 'mentions'>,
): boolean {
	if (member.state === 'killed' || member.state === 'working') {
		return false;
	}
	if (message.author === member.name) {
		return false;
	}
	const cursor = member.parkedOn?.since ?? member.lastReadSeq;
	if (message.seq <= cursor) {
		return false;
	}
	if (member.parkedOn && !member.parkedOn.mentionsOnly) {
		return true;
	}
	return message.mentions.some(
		(target) =>
			target === 'all' ||
			target === member.name ||
			(member.name.startsWith(`${target}-`) &&
				/^[0-9]+$/.test(member.name.slice(target.length + 1))),
	);
}
