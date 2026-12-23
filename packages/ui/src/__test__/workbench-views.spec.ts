import { describe, expect, it } from 'vitest';
import {
	selectWorkbenchState,
	type SwarmMemberItem,
	type SwarmMessageItem,
} from '../models/workbench.js';
import {
	clampSkydiveFps,
	clampSkydiveQuality,
	normalizePointerCoords,
} from '../utils/screen-helpers.js';
import {
	applyComposerCompletion,
	computeComposerTrigger,
	computeMentionGraph,
	parseMessageTokens,
} from '../utils/swarm-helpers.js';
import {
	getToolResultRenderer,
	registerToolResultRenderer,
	unregisterToolResultRenderer,
} from '../views/tools/ToolResultCard.js';

describe('@codewiz/ui swarm helpers', () => {
	it('parses @mention and #seq tokens while ignoring emails', () => {
		const segments = parseMessageTokens('Hi @arch-core, see #12 and #45; contact dev@example.com');
		expect(segments).toEqual([
			{ kind: 'text', value: 'Hi ' },
			{ kind: 'mention', target: 'arch-core', raw: '@arch-core' },
			{ kind: 'text', value: ', see ' },
			{ kind: 'seqRef', seq: 12, raw: '#12' },
			{ kind: 'text', value: ' and ' },
			{ kind: 'seqRef', seq: 45, raw: '#45' },
			{ kind: 'text', value: '; contact dev@example.com' },
		]);
	});

	it('computes directed mention graph edges and fan-out for @all', () => {
		const members: SwarmMemberItem[] = [
			{ name: 'coordinator', role: 'coordinator', backend: 'pi', state: 'waiting' },
			{ name: 'worker-1', role: 'worker', backend: 'codex', state: 'working' },
			{ name: 'verifier', role: 'verifier', backend: 'gemini', state: 'waiting' },
		];
		const messages: SwarmMessageItem[] = [
			{
				seq: 1,
				id: 'm1',
				channelId: 'general',
				author: 'coordinator',
				kind: 'brief',
				text: '@worker-1 implement feature',
				mentions: ['worker-1'],
				refs: [],
				timestamp: 1000,
			},
			{
				seq: 2,
				id: 'm2',
				channelId: 'general',
				author: 'worker-1',
				kind: 'post',
				text: '@verifier please review #1',
				mentions: ['verifier'],
				refs: [1],
				timestamp: 2000,
			},
			{
				seq: 3,
				id: 'm3',
				channelId: 'general',
				author: 'coordinator',
				kind: 'post',
				text: '@all sync',
				mentions: ['all'],
				refs: [],
				timestamp: 3000,
			},
		];

		const graph = computeMentionGraph(members, messages, 360, 240);
		expect(graph.nodes).toHaveLength(3);
		const coordNode = graph.nodes.find((n) => n.name === 'coordinator');
		expect(coordNode?.outCount).toBe(3); // worker-1 twice + verifier once

		const coordToWorker = graph.edges.find((e) => e.id === 'coordinator->worker-1');
		expect(coordToWorker?.count).toBe(2);
		expect(coordToWorker?.lastSeq).toBe(3);

		const workerToVerifier = graph.edges.find((e) => e.id === 'worker-1->verifier');
		expect(workerToVerifier?.count).toBe(1);
	});

	it('detects and applies composer @mention, #channel, and #seq triggers', () => {
		const t1 = computeComposerTrigger('hello @wo', 9);
		expect(t1).toEqual({ kind: 'mention', query: 'wo', start: 6, end: 9 });
		const applied1 = applyComposerCompletion('hello @wo', t1!, '@worker-1');
		expect(applied1).toEqual({ text: 'hello @worker-1 ', nextCursor: 16 });

		const t2 = computeComposerTrigger('see #14', 7);
		expect(t2).toEqual({ kind: 'seq', query: '14', start: 4, end: 7 });

		const t3 = computeComposerTrigger('#gen', 4);
		expect(t3).toEqual({ kind: 'channel', query: 'gen', start: 0, end: 4 });
		const applied3 = applyComposerCompletion('#gen topic', t3!, '#general');
		expect(applied3).toEqual({ text: '#general topic', nextCursor: 8 });
	});
});

describe('@codewiz/ui screen helpers & state normalization', () => {
	it('normalizes and clamps pointer coordinates to [0, 1]', () => {
		const rect = { left: 100, top: 50, width: 400, height: 200 };
		expect(normalizePointerCoords(300, 150, rect)).toEqual({ x: 0.5, y: 0.5 });
		expect(normalizePointerCoords(50, 300, rect)).toEqual({ x: 0, y: 1 });
		expect(normalizePointerCoords(10, 10, { left: 0, top: 0, width: 0, height: 0 })).toEqual({
			x: 0,
			y: 0,
		});
		expect(clampSkydiveFps(60)).toBe(30);
		expect(clampSkydiveFps(0)).toBe(1);
		expect(clampSkydiveQuality(10)).toBe(20);
		expect(clampSkydiveQuality(100)).toBe(95);
	});

	it('normalizes cold AppStateSnapshot safely and supports custom tool result renderers', () => {
		const state = selectWorkbenchState({ rev: 1 });
		expect(state.channels).toHaveLength(1);
		expect(state.channels[0].channelId).toBe('general');
		expect(state.skydive.mode).toBe('observe');
		expect(state.remote.enabled).toBe(false);

		const custom = () => null;
		registerToolResultRenderer('text', custom);
		expect(getToolResultRenderer('text')).toBe(custom);
		unregisterToolResultRenderer('text');
		expect(getToolResultRenderer('text')).toBeUndefined();
	});
});
