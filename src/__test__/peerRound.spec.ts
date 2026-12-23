import { describe, expect, it } from 'vitest';
import { discussionNotes, planPeerRound, runPeerDiscussion } from '../agent/peer-round.js';
import { normalizeChatParticipants, resolveDiscussionRounds } from '../shared/agent-routing.js';

const participants = [
	{ agent: 'gemini', model: 'gemini-model' },
	{ agent: 'codex', model: 'codex-model' },
	{ agent: 'traex', model: 'traex-model' },
] as const;

const control = () => ({ signal: new AbortController().signal, shouldConclude: () => false });
const unexpectedError = (_participant: unknown, error: unknown) => {
	throw error;
};

describe('peer discussion', () => {
	it('normalizes selected participants and the discussion length', () => {
		expect(
			normalizeChatParticipants([...participants, participants[0], { agent: 'unknown' }]),
		).toEqual(participants);
		expect(resolveDiscussionRounds(undefined)).toBe(3);
		expect(resolveDiscussionRounds('continuous')).toBe('continuous');
		expect(resolveDiscussionRounds(500)).toBe(3);
	});

	it('keeps every initial opinion blind, even for the lead, and freezes each later round', async () => {
		const { lead, order } = planPeerRound([...participants], 0, 'codex');
		const calls: string[] = [];
		const result = await runPeerDiscussion(
			order,
			lead,
			3,
			control(),
			async (peer, exchange) => {
				calls.push(`${exchange.phase}:${exchange.round}:${peer.agent}`);
				if (exchange.phase === 'independent') {
					expect(discussionNotes(exchange)).toEqual([]);
				} else if (exchange.phase === 'review') {
					expect(exchange.latest.map(({ text }) => text)).toEqual(
						order.map(({ agent }) => `${exchange.round - 1}:${agent}`),
					);
				} else {
					expect(peer).toBe(lead);
					expect(exchange.latest.map(({ text }) => text)).toEqual(
						order.map(({ agent }) => `3:${agent}`),
					);
				}
				return `${exchange.round}:${peer.agent}`;
			},
			unexpectedError,
		);
		expect(calls).toHaveLength(10);
		expect(calls.at(-1)).toBe('synthesis:3:codex');
		expect(result.at(-1)?.participant).toBe(lead);
	});

	it('keeps continuous discussion going until a graceful conclusion', async () => {
		let conclude = false;
		const rounds: number[] = [];
		const group = participants.slice(0, 2);
		await runPeerDiscussion(
			group,
			undefined,
			'continuous',
			{
				...control(),
				shouldConclude: () => conclude,
			},
			async (_, exchange) => {
				rounds.push(exchange.round);
				if (exchange.round === 4) conclude = true;
				return 'opinion';
			},
			unexpectedError,
		);
		expect(rounds).toEqual([1, 1, 2, 2, 3, 3, 4, 4, 4]);
	});

	it('automatically summarizes peer-only discussions and falls back if the first writer fails', async () => {
		const group = participants.slice(0, 2);
		const calls: string[] = [];
		const result = await runPeerDiscussion(
			group,
			undefined,
			2,
			control(),
			async (peer, exchange) => {
				if (exchange.phase !== 'synthesis') return peer.agent;
				expect(exchange.latest).toHaveLength(2);
				calls.push(peer.agent);
				return peer.agent === 'gemini' ? undefined : '讨论纪要';
			},
			unexpectedError,
		);
		expect(calls).toEqual(['gemini', 'codex']);
		expect(result.at(-1)?.text).toBe('讨论纪要');
	});

	it('runs speakers in the same round concurrently while preserving order', async () => {
		let active = 0;
		let peakActive = 0;
		const result = await runPeerDiscussion(
			[...participants],
			undefined,
			1,
			control(),
			async (peer, exchange) => {
				if (exchange.phase === 'synthesis') return 'summary';
				active++;
				peakActive = Math.max(peakActive, active);
				await new Promise((resolve) => setTimeout(resolve, 15));
				active--;
				return peer.agent;
			},
			unexpectedError,
		);
		expect(peakActive).toBe(3);
		expect(result.map(({ text }) => text)).toEqual(['gemini', 'codex', 'traex', 'summary']);
	});

	it('stops immediately without starting the next round or the synthesis', async () => {
		const controller = new AbortController();
		const phases: string[] = [];
		const result = await runPeerDiscussion(
			[...participants],
			participants[1],
			'continuous',
			{
				signal: controller.signal,
				shouldConclude: () => false,
			},
			async (peer, exchange) => {
				phases.push(`${exchange.phase}:${exchange.round}:${peer.agent}`);
				controller.abort();
				return 'partial';
			},
			unexpectedError,
		);
		expect(phases.every((entry) => entry.startsWith('independent:1:'))).toBe(true);
		expect(result).toEqual([]);
	});

	it('keeps source labels, earlier assumptions and later conclusions within each note budget', () => {
		const initial = [{ participant: participants[0], text: 'initial' }];
		const latest = [{ participant: participants[0], text: 'a'.repeat(9_000) + 'conclusion' }];
		const notes = discussionNotes({ initial, latest, phase: 'review', round: 3 });
		expect(notes.map(({ id }) => id)).toEqual(['初稿/gemini', '当前/gemini']);
		expect(notes[1].text.length).toBeLessThanOrEqual(3_000);
		expect(notes[1].text.endsWith('conclusion')).toBe(true);
	});

	it('continues with the available models after one model fails', async () => {
		const failures: string[] = [];
		const result = await runPeerDiscussion(
			[...participants],
			undefined,
			2,
			control(),
			async (peer) => {
				if (peer.agent === 'codex') throw new Error('offline');
				return peer.agent;
			},
			(peer) => failures.push(peer.agent),
		);
		expect(failures).toEqual(['codex']);
		expect(result.map(({ text }) => text)).toEqual(['gemini', 'traex', 'gemini']);
	});
});
