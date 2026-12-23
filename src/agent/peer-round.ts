import type { ChatAssistant, ChatParticipant } from '../shared/agent-routing.js';

export type PeerOpinion = { participant: ChatParticipant; text: string };

export function planPeerRound(
	participants: ChatParticipant[],
	turn: number,
	leadAgent?: ChatAssistant,
) {
	const lead =
		participants.length > 1 ? participants.find(({ agent }) => agent === leadAgent) : undefined;
	const peers = participants.filter((participant) => participant !== lead);
	const offset = turn % Math.max(1, peers.length);
	return {
		lead,
		order: [...peers.slice(offset), ...peers.slice(0, offset), ...(lead ? [lead] : [])],
	};
}

export type PeerExchange = {
	phase: 'independent' | 'review' | 'synthesis';
	round: number;
	initial: readonly PeerOpinion[];
	latest: readonly PeerOpinion[];
};

export function discussionNotes({ initial, latest }: PeerExchange) {
	const excerpt = (text: string, limit: number) =>
		text.length <= limit ? text : `${text.slice(0, limit - 515)}\n[…已截取…]\n${text.slice(-500)}`;
	return [
		...(initial === latest ? [] : initial).map(({ participant, text }) => ({
			id: `初稿/${participant.agent}`,
			text: excerpt(text, 2_000),
		})),
		...latest.map(({ participant, text }) => ({
			id: `当前/${participant.agent}`,
			text: excerpt(text, 3_000),
		})),
	];
}

export async function runPeerDiscussion(
	participants: ChatParticipant[],
	lead: ChatParticipant | undefined,
	rounds: number | 'continuous',
	control: { signal: AbortSignal; shouldConclude: () => boolean },
	respond: (participant: ChatParticipant, exchange: PeerExchange) => Promise<string | undefined>,
	onError: (participant: ChatParticipant, error: unknown) => void,
): Promise<PeerOpinion[]> {
	const { signal, shouldConclude } = control;
	let speakers = participants;
	let initial: PeerOpinion[] = [];
	let latest: PeerOpinion[] = [];
	let completedRounds = 0;

	const collect = async (
		speaker: ChatParticipant,
		exchange: PeerExchange,
	): Promise<PeerOpinion | undefined> => {
		if (signal.aborted) return undefined;
		try {
			const text = await respond(speaker, exchange);
			if (text?.trim() && !signal.aborted) return { participant: speaker, text };
		} catch (error) {
			if (!signal.aborted) onError(speaker, error);
		}
		return undefined;
	};

	for (let round = 1; rounds === 'continuous' || round <= rounds; round++) {
		const exchange: PeerExchange = {
			phase: round === 1 ? 'independent' : 'review',
			round,
			initial,
			latest,
		};
		// 同一轮的所有响应拿到同一个快照并并行执行，按 speakers 顺序归集结果。
		const settled = await Promise.all(speakers.map((speaker) => collect(speaker, exchange)));
		const next = settled.filter((item): item is PeerOpinion => Boolean(item));
		if (round === 1) initial = next;
		if (next.length) {
			latest = next;
			completedRounds = round;
		}
		if (signal.aborted || shouldConclude() || next.length < Math.min(2, speakers.length)) break;
		speakers = next.map(({ participant }) => participant);
	}
	const synthesis: PeerOpinion[] = [];
	if (latest.length) {
		const summarizers = new Set([
			...(lead ? [lead] : []),
			...latest.map(({ participant }) => participant),
		]);
		for (const speaker of summarizers) {
			if (signal.aborted || synthesis.length) break;
			const summary = await collect(speaker, {
				phase: 'synthesis',
				round: completedRounds,
				initial,
				latest,
			});
			if (summary) synthesis.push(summary);
		}
	}
	return [...latest, ...synthesis];
}
