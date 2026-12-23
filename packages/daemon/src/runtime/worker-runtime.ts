import type { SwarmBackend } from '@codewiz/shared';

export interface RuntimeAvailability {
	available: boolean;
	version?: string;
	reason?: string;
}

export interface RuntimeCapabilities {
	persistent: boolean;
	steer: boolean;
	fork: boolean;
	customTools: boolean;
	switchModel: boolean;
}

export interface StartSessionOptions {
	sessionId: string;
	cwd: string;
	model?: string;
	readonly?: boolean;
	systemPromptAppend?: string;
	resumeSessionRef?: string;
	forkFromSessionRef?: string;
	sessionName?: string;
	env?: Record<string, string>;
}

export interface WorkerSessionHandle {
	sessionId: string;
	backend: SwarmBackend;
	cwd: string;
	model?: string;
	sessionRef?: string;
}

export interface WorkerTurnResult {
	status: 'completed' | 'failed' | 'cancelled';
	text: string;
	error?: string;
	sessionRef?: string;
}

export interface WorkerTurnCallbacks {
	onSessionRef?: (sessionRef: string) => void;
	onTextDelta?: (delta: string) => void;
	onToolStart?: (event: { id: string; name: string; args?: Record<string, unknown> }) => void;
	onToolEnd?: (event: { id: string; name: string; isError?: boolean; output?: string }) => void;
	onEvent?: (event: { type: string; summary: string; raw?: unknown }) => void;
}

export interface WorkerRuntime {
	readonly id: SwarmBackend;
	readonly capabilities: RuntimeCapabilities;
	checkAvailability(): Promise<RuntimeAvailability>;
	startSession(options: StartSessionOptions): Promise<WorkerSessionHandle>;
	sendPrompt(
		sessionId: string,
		prompt: string,
		callbacks?: WorkerTurnCallbacks,
	): Promise<WorkerTurnResult>;
	steer(sessionId: string, instruction: string): Promise<{ accepted: boolean; reason?: string }>;
	followUp?(
		sessionId: string,
		instruction: string,
	): Promise<{ accepted: boolean; reason?: string }>;
	forkSession?(
		sourceSessionRef: string,
		options: Omit<StartSessionOptions, 'forkFromSessionRef'>,
	): Promise<WorkerSessionHandle>;
	switchModel(sessionId: string, model: string): Promise<void>;
	abort(sessionId: string): Promise<void>;
	disposeSession(sessionId: string): Promise<void>;
	dispose(): Promise<void>;
}

export class RuntimeRegistry {
	private readonly runtimes = new Map<SwarmBackend, WorkerRuntime>();

	public constructor(
		runtimes: WorkerRuntime[] = [],
		private readonly defaultOrder: SwarmBackend[] = ['pi', 'codex', 'traex', 'gemini'],
	) {
		for (const runtime of runtimes) {
			this.register(runtime);
		}
	}

	public register(runtime: WorkerRuntime): void {
		this.runtimes.set(runtime.id, runtime);
	}

	public get(backend: SwarmBackend): WorkerRuntime | undefined {
		return this.runtimes.get(backend);
	}

	public require(backend: SwarmBackend): WorkerRuntime {
		const runtime = this.runtimes.get(backend);
		if (!runtime) {
			throw new Error(`未注册后端运行时：${backend}`);
		}
		return runtime;
	}

	public list(): WorkerRuntime[] {
		return [...this.runtimes.values()];
	}

	public async checkAll(): Promise<Partial<Record<SwarmBackend, RuntimeAvailability>>> {
		const entries = await Promise.all(
			[...this.runtimes.entries()].map(async ([id, runtime]) => {
				try {
					return [id, await runtime.checkAvailability()] as const;
				} catch (error) {
					return [
						id,
						{
							available: false,
							reason: error instanceof Error ? error.message : String(error),
						},
					] as const;
				}
			}),
		);
		return Object.fromEntries(entries) as Partial<Record<SwarmBackend, RuntimeAvailability>>;
	}

	/**
	 * Resolve preferred backend; if unavailable (e.g. Pi has no configured provider credentials),
	 * gracefully fall back to the first available backend in defaultOrder.
	 */
	public async resolveAvailable(
		preferred: SwarmBackend,
		allowFallback = true,
		exclude?: Iterable<SwarmBackend>,
	): Promise<{ runtime: WorkerRuntime; fallbackFrom?: SwarmBackend; reason?: string }> {
		const excluded = new Set<SwarmBackend>(exclude ?? []);
		const primary = excluded.has(preferred) ? undefined : this.runtimes.get(preferred);
		let primaryReason: string | undefined;
		if (primary) {
			const avail = await primary.checkAvailability().catch((err) => ({
				available: false,
				reason: err instanceof Error ? err.message : String(err),
			}));
			if (avail.available) {
				return { runtime: primary };
			}
			primaryReason = avail.reason;
		} else {
			primaryReason = excluded.has(preferred)
				? `后端 ${preferred} 本轮已尝试失败`
				: `未注册后端 ${preferred}`;
		}

		if (!allowFallback) {
			throw new Error(`执行端 ${preferred} 不可用：${primaryReason ?? '未知原因'}`);
		}

		for (const candidateId of this.defaultOrder) {
			if (candidateId === preferred || excluded.has(candidateId)) {
				continue;
			}
			const candidate = this.runtimes.get(candidateId);
			if (!candidate) {
				continue;
			}
			const avail = await candidate.checkAvailability().catch(() => ({ available: false }));
			if (avail.available) {
				return {
					runtime: candidate,
					fallbackFrom: preferred,
					reason: primaryReason,
				};
			}
		}

		throw new Error(`所有可用后端均未就绪（首选 ${preferred}：${primaryReason ?? '不可用'}）。`);
	}

	public async disposeAll(): Promise<void> {
		await Promise.all([...this.runtimes.values()].map((runtime) => runtime.dispose()));
	}
}
