import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {
	RemoteDeviceSession,
	RemoteExchangeRequest,
	RemoteExchangeResponse,
	RemotePairResponse,
	RemoteScope,
} from '@codewiz/shared';

export const ALL_REMOTE_SCOPES: readonly RemoteScope[] = ['read', 'approve', 'command', 'skydive'];

interface PendingPairingCode {
	code: string;
	scopes: RemoteScope[];
	expiresAt: number;
	consumed: boolean;
}

interface StoredDeviceRecord extends RemoteDeviceSession {
	tokenHash: string;
}

export type AuthPrincipal =
	| { kind: 'master'; scopes: readonly RemoteScope[] }
	| { kind: 'device'; session: RemoteDeviceSession; scopes: readonly RemoteScope[] };

export interface RemoteAuthManagerOptions {
	masterToken: string;
	storageDir?: string;
	pairingTtlMs?: number;
	maxFailedAttempts?: number;
	lockoutMs?: number;
	now?: () => number;
}

function hashToken(token: string): string {
	return crypto.createHash('sha256').update(token).digest('hex');
}

function safeEqualString(a: string, b: string): boolean {
	const bufA = Buffer.from(a, 'utf8');
	const bufB = Buffer.from(b, 'utf8');
	if (bufA.length !== bufB.length) {
		return false;
	}
	return crypto.timingSafeEqual(bufA, bufB);
}

export class RemoteAuthManager {
	private readonly masterToken: string;
	private readonly pairingTtlMs: number;
	private readonly maxFailedAttempts: number;
	private readonly lockoutMs: number;
	private readonly now: () => number;
	private readonly devicesFile?: string;
	private readonly pairings = new Map<string, PendingPairingCode>();
	private readonly devicesByHash = new Map<string, StoredDeviceRecord>();
	private readonly devicesById = new Map<string, StoredDeviceRecord>();
	private failedAttempts = 0;
	private lockedUntil = 0;
	private writeChain: Promise<void> = Promise.resolve();

	public constructor(options: RemoteAuthManagerOptions) {
		if (!options.masterToken || options.masterToken.length < 32) {
			throw new Error('CODEWIZ_DAEMON_TOKEN 至少需要 32 个字符。');
		}
		this.masterToken = options.masterToken;
		this.pairingTtlMs = options.pairingTtlMs ?? 120_000;
		this.maxFailedAttempts = options.maxFailedAttempts ?? 5;
		this.lockoutMs = options.lockoutMs ?? 5 * 60_000;
		this.now = options.now ?? (() => Date.now());
		if (options.storageDir) {
			this.devicesFile = path.join(options.storageDir, 'remote-devices.json');
		}
	}

	public async init(): Promise<void> {
		if (!this.devicesFile) {
			return;
		}
		try {
			const raw = await fs.readFile(this.devicesFile, 'utf8');
			const parsed = JSON.parse(raw) as { devices?: StoredDeviceRecord[] };
			if (Array.isArray(parsed.devices)) {
				for (const record of parsed.devices) {
					if (!record.revoked && record.sessionId && record.tokenHash) {
						this.devicesByHash.set(record.tokenHash, record);
						this.devicesById.set(record.sessionId, record);
					}
				}
			}
		} catch {
			// Fresh storage
		}
	}

	public authenticate(token: string | undefined): AuthPrincipal | null {
		if (!token) {
			return null;
		}
		const trimmed = token.trim();
		if (!trimmed) {
			return null;
		}
		if (safeEqualString(trimmed, this.masterToken)) {
			return { kind: 'master', scopes: ALL_REMOTE_SCOPES };
		}
		const hashed = hashToken(trimmed);
		const device = this.devicesByHash.get(hashed);
		if (!device || device.revoked) {
			return null;
		}
		device.lastSeenAt = this.now();
		return {
			kind: 'device',
			session: this.toPublicSession(device),
			scopes: device.scopes,
		};
	}

	public authenticateHeader(authHeader: string | undefined): AuthPrincipal | null {
		if (!authHeader?.startsWith('Bearer ')) {
			return null;
		}
		return this.authenticate(authHeader.slice('Bearer '.length));
	}

	public hasScope(principal: AuthPrincipal, required: RemoteScope): boolean {
		return principal.kind === 'master' || principal.scopes.includes(required);
	}

	public createPairingCode(
		scopes: RemoteScope[] = ['read', 'approve'],
		baseUrl?: string,
	): RemotePairResponse {
		const currentTime = this.now();
		this.pruneExpiredPairings(currentTime);
		const normalizedScopes = scopes.filter((scope): scope is RemoteScope =>
			ALL_REMOTE_SCOPES.includes(scope),
		);
		const effectiveScopes: RemoteScope[] =
			normalizedScopes.length > 0 ? [...new Set(normalizedScopes)] : ['read'];

		const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
		const expiresAt = currentTime + this.pairingTtlMs;
		this.pairings.set(code, {
			code,
			scopes: effectiveScopes,
			expiresAt,
			consumed: false,
		});
		return {
			code,
			expiresAt,
			scopes: effectiveScopes,
			...(baseUrl ? { pairUrl: `${baseUrl.replace(/\/$/, '')}/app/?pair=${code}` } : {}),
		};
	}

	public async exchangePairingCode(req: RemoteExchangeRequest): Promise<RemoteExchangeResponse> {
		const currentTime = this.now();
		if (currentTime < this.lockedUntil) {
			const remainSec = Math.ceil((this.lockedUntil - currentTime) / 1000);
			throw new Error(`配对尝试失败次数过多，已锁定（剩余 ${remainSec}s）。`);
		}

		const code = req.code.trim();
		const entry = this.pairings.get(code);
		if (!entry || entry.consumed || currentTime > entry.expiresAt) {
			this.failedAttempts += 1;
			if (this.failedAttempts >= this.maxFailedAttempts) {
				this.lockedUntil = currentTime + this.lockoutMs;
				this.failedAttempts = 0;
				throw new Error('配对码错误次数过多，已触发安全锁定。');
			}
			throw new Error('配对码无效、已使用或已过期。');
		}

		// Consume immediately (single-use) and reset failure counter
		entry.consumed = true;
		this.pairings.delete(code);
		this.failedAttempts = 0;

		const sessionId = `dev_${crypto.randomUUID().slice(0, 10)}`;
		const token = `cw_dev_${crypto.randomBytes(32).toString('hex')}`;
		const record: StoredDeviceRecord = {
			sessionId,
			deviceName: req.deviceName.trim() || 'Remote Device',
			platform: req.platform?.trim() || undefined,
			scopes: [...entry.scopes],
			createdAt: currentTime,
			lastSeenAt: currentTime,
			tokenHash: hashToken(token),
		};

		this.devicesByHash.set(record.tokenHash, record);
		this.devicesById.set(record.sessionId, record);
		await this.persistDevices();

		return {
			sessionId,
			token,
			scopes: record.scopes,
		};
	}

	public listDevices(): RemoteDeviceSession[] {
		return [...this.devicesById.values()]
			.filter((d) => !d.revoked)
			.map((d) => this.toPublicSession(d));
	}

	public async revokeDevice(sessionId: string): Promise<boolean> {
		const record = this.devicesById.get(sessionId);
		if (!record) {
			return false;
		}
		record.revoked = true;
		this.devicesById.delete(sessionId);
		this.devicesByHash.delete(record.tokenHash);
		await this.persistDevices();
		return true;
	}

	public async revokeAllDevices(): Promise<number> {
		const count = this.devicesById.size;
		this.devicesById.clear();
		this.devicesByHash.clear();
		await this.persistDevices();
		return count;
	}

	private pruneExpiredPairings(now: number): void {
		for (const [code, item] of this.pairings.entries()) {
			if (item.consumed || now > item.expiresAt) {
				this.pairings.delete(code);
			}
		}
	}

	private toPublicSession(record: StoredDeviceRecord): RemoteDeviceSession {
		return {
			sessionId: record.sessionId,
			deviceName: record.deviceName,
			platform: record.platform,
			scopes: [...record.scopes],
			createdAt: record.createdAt,
			lastSeenAt: record.lastSeenAt,
		};
	}

	private async persistDevices(): Promise<void> {
		if (!this.devicesFile) {
			return;
		}
		const serialized = JSON.stringify({ devices: [...this.devicesById.values()] }, null, 2);
		const file = this.devicesFile;
		this.writeChain = this.writeChain
			.catch(() => undefined)
			.then(async () => {
				await fs.mkdir(path.dirname(file), { recursive: true });
				const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
				await fs.writeFile(tmp, serialized, 'utf8');
				await fs.rename(tmp, file);
			});
		return this.writeChain;
	}
}
