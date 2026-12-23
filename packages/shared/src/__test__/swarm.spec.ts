import { describe, expect, it } from 'vitest';
import {
	isValidSwarmMemberName,
	parseBoardMentions,
	parseBoardSeqRefs,
	shouldWakeMember,
} from '../swarm.js';

describe('@codewiz/shared swarm helpers', () => {
	it('validates swarm member names and rejects reserved names', () => {
		expect(isValidSwarmMemberName('arch-core')).toBe(true);
		expect(isValidSwarmMemberName('worker_1')).toBe(true);
		expect(isValidSwarmMemberName('all')).toBe(false);
		expect(isValidSwarmMemberName('user')).toBe(false);
		expect(isValidSwarmMemberName('coordinator-1')).toBe(false);
		expect(isValidSwarmMemberName('BadCaps')).toBe(false);
	});

	it('parses @mentions and #seq references cleanly', () => {
		const text =
			'@coordinator [done] 基于 #4 和 #12 完成，交由 @verifier 验收，同步 @worker；邮箱 a@b.com 不算';
		expect(parseBoardMentions(text)).toEqual(['coordinator', 'verifier', 'worker']);
		expect(parseBoardSeqRefs(text)).toEqual([4, 12]);
	});

	it('wakes waiting or stopped members on direct @mention, sharded prefix, @all, or mentionsOnly=false', () => {
		const baseMember = { name: 'worker-2', state: 'waiting' as const, lastReadSeq: 5 };
		expect(
			shouldWakeMember(baseMember, { seq: 6, author: 'coordinator', mentions: ['worker-2'] }),
		).toBe(true);
		expect(
			shouldWakeMember(baseMember, { seq: 6, author: 'coordinator', mentions: ['worker'] }),
		).toBe(true);
		expect(shouldWakeMember(baseMember, { seq: 6, author: 'coordinator', mentions: ['all'] })).toBe(
			true,
		);
		expect(
			shouldWakeMember(baseMember, { seq: 6, author: 'coordinator', mentions: ['other'] }),
		).toBe(false);
		expect(
			shouldWakeMember(
				{ ...baseMember, parkedOn: { since: 5, mentionsOnly: false, parkedAt: 1 } },
				{ seq: 6, author: 'coordinator', mentions: ['other'] },
			),
		).toBe(true);
		expect(
			shouldWakeMember(
				{ ...baseMember, state: 'stopped' },
				{ seq: 6, author: 'coordinator', mentions: ['worker-2'] },
			),
		).toBe(true);
		expect(
			shouldWakeMember(
				{ ...baseMember, state: 'killed' },
				{ seq: 6, author: 'coordinator', mentions: ['all'] },
			),
		).toBe(false);
		expect(shouldWakeMember(baseMember, { seq: 6, author: 'worker-2', mentions: ['all'] })).toBe(
			false,
		);
		expect(
			shouldWakeMember(baseMember, { seq: 5, author: 'coordinator', mentions: ['worker-2'] }),
		).toBe(false);
	});
});
