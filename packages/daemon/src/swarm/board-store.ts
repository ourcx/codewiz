import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { SwarmChannel, SwarmMember, SwarmMessage, SwarmSession } from '@codewiz/shared';

export interface PersistedSwarmRoster {
	version: 1;
	updatedAt: number;
	session: SwarmSession;
	channels: SwarmChannel[];
	roster: SwarmMember[];
}

/**
 * Persists a swarm's append-only message board (`board.jsonl`) and atomic roster (`roster.json`).
 * - `<storageDir>/swarms/<swarmId>/board.jsonl`
 * - `<storageDir>/swarms/<swarmId>/roster.json`
 */
export class SwarmBoardStore {
	private readonly swarmDir: string;
	private readonly boardFile: string;
	private readonly rosterFile: string;
	private boardWriteChain: Promise<void> = Promise.resolve();
	private rosterWriteChain: Promise<void> = Promise.resolve();

	public constructor(storageDir: string, swarmId: string) {
		const safeId = swarmId.replace(/[^a-zA-Z0-9_-]/g, '_');
		this.swarmDir = path.join(storageDir, 'swarms', safeId);
		this.boardFile = path.join(this.swarmDir, 'board.jsonl');
		this.rosterFile = path.join(this.swarmDir, 'roster.json');
	}

	public async appendMessage(message: SwarmMessage): Promise<void> {
		const line = `${JSON.stringify(message)}\n`;
		this.boardWriteChain = this.boardWriteChain
			.catch(() => undefined)
			.then(async () => {
				await fs.mkdir(this.swarmDir, { recursive: true });
				await fs.appendFile(this.boardFile, line, 'utf8');
			});
		return this.boardWriteChain;
	}

	public async clearBoard(): Promise<void> {
		this.boardWriteChain = this.boardWriteChain
			.catch(() => undefined)
			.then(async () => {
				await fs.mkdir(this.swarmDir, { recursive: true });
				await fs.writeFile(this.boardFile, '', 'utf8');
			});
		return this.boardWriteChain;
	}

	public async saveRoster(
		session: SwarmSession,
		channels: SwarmChannel[],
		roster: SwarmMember[],
	): Promise<void> {
		const payload: PersistedSwarmRoster = {
			version: 1,
			updatedAt: Date.now(),
			session,
			channels,
			roster,
		};
		const serialized = JSON.stringify(payload, null, 2);
		this.rosterWriteChain = this.rosterWriteChain
			.catch(() => undefined)
			.then(async () => {
				await fs.mkdir(this.swarmDir, { recursive: true });
				const tmp = `${this.rosterFile}.${process.pid}.${Date.now()}.tmp`;
				await fs.writeFile(tmp, serialized, 'utf8');
				await fs.rename(tmp, this.rosterFile);
			});
		return this.rosterWriteChain;
	}

	public async load(): Promise<{
		rosterState?: PersistedSwarmRoster;
		messages: SwarmMessage[];
	}> {
		let rosterState: PersistedSwarmRoster | undefined;
		try {
			const raw = await fs.readFile(this.rosterFile, 'utf8');
			const parsed = JSON.parse(raw) as Partial<PersistedSwarmRoster>;
			if (parsed.version === 1 && parsed.session && Array.isArray(parsed.roster)) {
				// On daemon restart, live processes are gone; mark waiting/working as stopped so @mention revives them.
				rosterState = {
					version: 1,
					updatedAt: parsed.updatedAt ?? Date.now(),
					session: parsed.session,
					channels: Array.isArray(parsed.channels) ? parsed.channels : [],
					roster: parsed.roster.map((member) =>
						member.state === 'working' || member.state === 'waiting'
							? { ...member, state: 'stopped', parkedOn: undefined }
							: member,
					),
				};
			}
		} catch {
			// No persisted roster yet
		}

		const messages: SwarmMessage[] = [];
		try {
			const rawBoard = await fs.readFile(this.boardFile, 'utf8');
			for (const line of rawBoard.split('\n')) {
				const trimmed = line.replace(/\r$/, '').trim();
				if (!trimmed) {
					continue;
				}
				try {
					messages.push(JSON.parse(trimmed) as SwarmMessage);
				} catch {
					// Skip corrupted trailing line
				}
			}
		} catch {
			// No board.jsonl yet
		}

		return { rosterState, messages };
	}
}
