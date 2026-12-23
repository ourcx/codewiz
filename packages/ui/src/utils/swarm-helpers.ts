import type { SwarmMemberItem, SwarmMessageItem } from '../models/workbench.js';

export type MessageSegment =
	| { kind: 'text'; value: string }
	| { kind: 'mention'; target: string; raw: string }
	| { kind: 'seqRef'; seq: number; raw: string };

const TOKEN_PATTERN = /(@[a-zA-Z0-9_-]{1,32})|(#(\d{1,7}))\b/g;

/**
 * Splits a board message into plain text, `@mention`, and `#seq` segments for safe React rendering.
 */
export function parseMessageTokens(text: string): MessageSegment[] {
	if (!text) {
		return [];
	}
	const segments: MessageSegment[] = [];
	let lastIndex = 0;

	for (const match of text.matchAll(TOKEN_PATTERN)) {
		const index = match.index ?? 0;
		// Avoid splitting emails like foo@bar.com when preceded by word chars.
		const prevChar = index > 0 ? text[index - 1] : '';
		if (match[1] && /[a-zA-Z0-9._-]/.test(prevChar)) {
			continue;
		}
		if (index > lastIndex) {
			segments.push({ kind: 'text', value: text.slice(lastIndex, index) });
		}
		if (match[1]) {
			segments.push({ kind: 'mention', target: match[1].slice(1), raw: match[1] });
		} else if (match[2] && match[3]) {
			segments.push({ kind: 'seqRef', seq: Number(match[3]), raw: match[2] });
		}
		lastIndex = index + match[0].length;
	}

	if (lastIndex < text.length) {
		segments.push({ kind: 'text', value: text.slice(lastIndex) });
	}
	return segments;
}

export interface MentionGraphNode {
	name: string;
	role: SwarmMemberItem['role'];
	state: SwarmMemberItem['state'];
	stalled?: boolean;
	x: number;
	y: number;
	inCount: number;
	outCount: number;
}

export interface MentionGraphEdge {
	id: string;
	from: string;
	to: string;
	count: number;
	lastSeq: number;
}

export interface MentionGraphLayout {
	width: number;
	height: number;
	nodes: MentionGraphNode[];
	edges: MentionGraphEdge[];
}

/**
 * Computes a deterministic SVG graph layout of swarm members and directed `@mention` edges.
 * Coordinator sits centered at top (when present); remaining members arrange along a clean arc/ring.
 */
export function computeMentionGraph(
	members: readonly SwarmMemberItem[],
	messages: readonly SwarmMessageItem[],
	width = 360,
	height = 240,
): MentionGraphLayout {
	const nodeMap = new Map<string, SwarmMemberItem>();
	for (const member of members) {
		nodeMap.set(member.name, member);
	}

	const edgeMap = new Map<string, MentionGraphEdge>();
	const inCounts = new Map<string, number>();
	const outCounts = new Map<string, number>();

	for (const message of messages) {
		const author = message.author;
		const parsedMentions =
			message.mentions.length > 0
				? message.mentions
				: parseMessageTokens(message.text)
						.filter(
							(seg): seg is Extract<MessageSegment, { kind: 'mention' }> => seg.kind === 'mention',
						)
						.map((seg) => seg.target);

		const uniqueTargets = new Set(parsedMentions);
		for (const rawTarget of uniqueTargets) {
			if (rawTarget === 'all') {
				for (const name of nodeMap.keys()) {
					if (name === author) continue;
					recordEdge(edgeMap, inCounts, outCounts, author, name, message.seq);
				}
				continue;
			}
			if (rawTarget === author) {
				continue;
			}
			if (!nodeMap.has(author)) {
				nodeMap.set(author, {
					name: author,
					role: author === 'coordinator' ? 'coordinator' : 'worker',
					backend: 'pi',
					state: 'waiting',
				});
			}
			if (!nodeMap.has(rawTarget)) {
				nodeMap.set(rawTarget, {
					name: rawTarget,
					role: rawTarget === 'coordinator' ? 'coordinator' : 'worker',
					backend: 'pi',
					state: 'waiting',
				});
			}
			recordEdge(edgeMap, inCounts, outCounts, author, rawTarget, message.seq);
		}
	}

	const allMembers = [...nodeMap.values()];
	const coordinator = allMembers.find((m) => m.role === 'coordinator' || m.name === 'coordinator');
	const others = allMembers.filter((m) => m !== coordinator);

	const nodes: MentionGraphNode[] = [];
	const cx = width / 2;
	const cy = height / 2;

	if (coordinator) {
		nodes.push({
			name: coordinator.name,
			role: coordinator.role,
			state: coordinator.state,
			stalled: coordinator.stalled,
			x: cx,
			y: others.length > 0 ? Math.max(36, height * 0.2) : cy,
			inCount: inCounts.get(coordinator.name) ?? 0,
			outCount: outCounts.get(coordinator.name) ?? 0,
		});
	}

	const count = others.length;
	const rx = Math.max(70, width * 0.36);
	const ry = Math.max(52, height * 0.29);
	const ringCenterY = coordinator ? height * 0.62 : cy;

	others.forEach((member, idx) => {
		const angle =
			count === 1
				? Math.PI / 2
				: coordinator
					? Math.PI * (0.12 + (0.76 * idx) / Math.max(1, count - 1))
					: (2 * Math.PI * idx) / count - Math.PI / 2;
		nodes.push({
			name: member.name,
			role: member.role,
			state: member.state,
			stalled: member.stalled,
			x: Math.round(cx + Math.cos(angle) * rx),
			y: Math.round(ringCenterY + Math.sin(angle) * ry),
			inCount: inCounts.get(member.name) ?? 0,
			outCount: outCounts.get(member.name) ?? 0,
		});
	});

	return {
		width,
		height,
		nodes,
		edges: [...edgeMap.values()].sort((a, b) => b.count - a.count || b.lastSeq - a.lastSeq),
	};
}

function recordEdge(
	edgeMap: Map<string, MentionGraphEdge>,
	inCounts: Map<string, number>,
	outCounts: Map<string, number>,
	from: string,
	to: string,
	seq: number,
): void {
	const id = `${from}->${to}`;
	const existing = edgeMap.get(id);
	if (existing) {
		existing.count += 1;
		existing.lastSeq = Math.max(existing.lastSeq, seq);
	} else {
		edgeMap.set(id, { id, from, to, count: 1, lastSeq: seq });
	}
	outCounts.set(from, (outCounts.get(from) ?? 0) + 1);
	inCounts.set(to, (inCounts.get(to) ?? 0) + 1);
}

export type ComposerTriggerKind = 'mention' | 'channel' | 'seq' | 'slash';

export interface ComposerTrigger {
	kind: ComposerTriggerKind;
	query: string;
	start: number;
	end: number;
}

/**
 * Detects an active `/command`, `@member`, `#channel`, or `#seq` autocomplete trigger right before `cursorPos`.
 */
export function computeComposerTrigger(text: string, cursorPos: number): ComposerTrigger | null {
	const head = text.slice(0, Math.max(0, Math.min(cursorPos, text.length)));
	const slashMatch = /^\/([a-zA-Z0-9_-]*)$/.exec(head);
	if (slashMatch) {
		const query = slashMatch[1] ?? '';
		return { kind: 'slash', query, start: 0, end: cursorPos };
	}
	const match = /(?:^|[\s([{"'])([@#])([a-zA-Z0-9_-]*)$/.exec(head);
	if (!match) {
		return null;
	}
	const sigil = match[1];
	const query = match[2] ?? '';
	const start = head.length - sigil.length - query.length;
	const end = cursorPos;

	if (sigil === '@') {
		return { kind: 'mention', query, start, end };
	}
	if (/^\d+$/.test(query)) {
		return { kind: 'seq', query, start, end };
	}
	return { kind: 'channel', query, start, end };
}

export function applyComposerCompletion(
	text: string,
	trigger: ComposerTrigger,
	replacement: string,
): { text: string; nextCursor: number } {
	const prefix = text.slice(0, trigger.start);
	const suffix = text.slice(trigger.end);
	const spacer = suffix.startsWith(' ') ? '' : ' ';
	const nextText = `${prefix}${replacement}${spacer}${suffix}`;
	return {
		text: nextText,
		nextCursor: prefix.length + replacement.length + spacer.length,
	};
}
