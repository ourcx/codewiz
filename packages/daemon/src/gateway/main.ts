import * as crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { UnifiedContextHub } from '../context/hub.js';
import { createDefaultRuntimeRegistry } from '../runtime/backends.js';
import { SwarmEngine } from '../swarm/engine.js';
import { DaemonBuiltinTools } from '../tools/builtin-packs.js';
import { RemoteAuthManager } from './remote-auth.js';
import { createDaemonServer } from './server.js';

interface CliArgs {
	workspaceRoot: string;
	storageDir: string;
	port: number;
	portExplicit: boolean;
	host: string;
	allowRemote: boolean;
	pwaDir?: string;
}

function detectDefaultPwaDir(): string | undefined {
	const entryDir =
		typeof process.argv[1] === 'string'
			? path.dirname(path.resolve(process.argv[1]))
			: process.cwd();
	const candidates = [path.join(entryDir, 'app'), path.resolve(process.cwd(), 'dist', 'app')];
	for (const candidate of candidates) {
		if (existsSync(path.join(candidate, 'index.html'))) {
			return candidate;
		}
	}
	return undefined;
}

function parseArgs(argv: string[]): CliArgs {
	let workspaceRoot = process.env.CODEWIZ_WORKSPACE_ROOT?.trim() || process.cwd();
	let storageDir =
		process.env.CODEWIZ_DAEMON_STORAGE?.trim() || path.join(homedir(), '.codewiz', 'daemon');
	let port = Number(process.env.CODEWIZ_DAEMON_PORT ?? 4876);
	let portExplicit = false;
	let host = process.env.CODEWIZ_DAEMON_HOST?.trim() || '127.0.0.1';
	let allowRemote = process.env.CODEWIZ_ALLOW_REMOTE === '1';
	let pwaDir: string | undefined = process.env.CODEWIZ_PWA_DIR?.trim() || undefined;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = argv[i + 1];
		if ((arg === '--workspace' || arg === '-w') && next) {
			workspaceRoot = next;
			i++;
		} else if ((arg === '--storage' || arg === '-s') && next) {
			storageDir = next;
			i++;
		} else if ((arg === '--port' || arg === '-p') && next) {
			port = Number(next);
			portExplicit = true;
			i++;
		} else if (arg === '--host' && next) {
			host = next;
			i++;
		} else if (arg === '--allow-remote') {
			allowRemote = true;
			host = '0.0.0.0';
		} else if (arg === '--pwa-dir' && next) {
			pwaDir = next;
			i++;
		}
	}

	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new Error(`无效端口：${port}`);
	}
	return {
		workspaceRoot: path.resolve(workspaceRoot),
		storageDir: path.resolve(storageDir),
		port,
		portExplicit,
		host,
		allowRemote,
		pwaDir: pwaDir ? path.resolve(pwaDir) : detectDefaultPwaDir(),
	};
}

export async function startDaemonCli(argv = process.argv.slice(2)): Promise<void> {
	const args = parseArgs(argv);
	const workspaceRoot = await fs.realpath(args.workspaceRoot);
	await fs.mkdir(args.storageDir, { recursive: true });

	const masterToken =
		process.env.CODEWIZ_DAEMON_TOKEN?.trim() ||
		process.env.CODEWIZ_TASK_TOKEN?.trim() ||
		crypto.randomBytes(32).toString('hex');

	const runtimes = createDefaultRuntimeRegistry({
		pi: {
			sessionDir: path.join(args.storageDir, 'pi-sessions'),
			agentDir: path.join(args.storageDir, 'pi-agent'),
		},
	});

	const broadcasters: {
		context?: (event: unknown) => void;
		board?: (msg: unknown) => void;
		snapshot?: (snap: unknown) => void;
		delta?: (delta: unknown) => void;
		skydiveBinary?: (sessionId: string, frameBuffer: Buffer) => void;
		skydiveEvent?: (type: string, payload: Record<string, unknown>) => void;
	} = {};

	const contextHub = new UnifiedContextHub({
		workspaceRoot,
		storageDir: args.storageDir,
		onUpdate: (event) => broadcasters.context?.(event),
	});
	const builtinTools = new DaemonBuiltinTools({
		artifactsDir: path.join(args.storageDir, 'artifacts'),
		workspaceRoot,
		onBinaryFrame: (sessionId, frameBuffer) => broadcasters.skydiveBinary?.(sessionId, frameBuffer),
		onSkydiveEvent: (type, payload) => broadcasters.skydiveEvent?.(type, payload),
	});
	const skydiveAdapter = builtinTools.createSkydiveAdapter();

	const swarm = new SwarmEngine({
		workspaceRoot,
		storageDir: args.storageDir,
		runtimes,
		contextHub,
		onBoardMessage: (msg) => broadcasters.board?.(msg),
		onSnapshotChange: (snap) => broadcasters.snapshot?.(snap),
		onMemberDelta: (delta) => broadcasters.delta?.(delta),
		onSlashCommand: async ({ command, args: rawArgs }) => {
			if (command === 'status') {
				const health = await builtinTools.refreshHealth();
				const sky = skydiveAdapter.getStateSnapshot?.();
				const packLines = health.map(
					(p) => `- 工具包 ${p.label}: ${p.status} (${p.toolCount} tools)`,
				);
				const skyLine = `- Skydive 控屏: ${sky?.active ? `运行中 (${sky.mode}, ${sky.fps}fps)` : '未启动'}`;
				return [...packLines, skyLine].join('\n');
			}
			if (command === 'skydive') {
				const sub = rawArgs.trim().toLowerCase() || 'start';
				if (sub === 'stop' || sub === 'off') {
					await skydiveAdapter.stopSession?.();
					return 'Skydive 实时控屏已停止。';
				}
				if (sub === 'emergency' || sub === 'kill') {
					await skydiveAdapter.emergencyStop();
					return '已触发 Skydive 紧急急停（Kill Switch），所有 AI 键鼠操作已中止。';
				}
				const mode =
					sub === 'agent' || sub === 'human' || sub === 'observe' || sub === 'paused'
						? sub
						: 'observe';
				const existing = skydiveAdapter.getStateSnapshot?.();
				if (existing?.active && typeof existing.sessionId === 'string' && sub !== 'start') {
					await skydiveAdapter.setMode?.(existing.sessionId, mode, 'slash_command');
					return `Skydive 已切换至 **${mode}** 模式（在左侧「实时画面」查看并操作）。`;
				}
				const started = (await skydiveAdapter.startSession({
					fps: 5,
					quality: 70,
					mode,
				})) as { sessionId?: string };
				return `Skydive 实时画面流已启动（session: \`${started.sessionId ?? 'default'}\`，模式: **${mode}**）。请切换到左侧「实时画面」查看桌面流，点击画面可随时人工抢占接管。`;
			}
			if (command === 'screen') {
				const screenshotTool = builtinTools
					.getTools()
					.find((t) => t.name === 'computer_screenshot');
				if (!screenshotTool) {
					return 'Computer Use 截屏工具未就绪。';
				}
				const res = (await screenshotTool.handler({ format: 'jpeg', maxWidth: 1280 })) as Record<
					string,
					unknown
				>;
				const width = res.width ?? '?';
				const height = res.height ?? '?';
				const artifactId = res.artifactId ?? res.id ?? '';
				return `已截取当前桌面画面（${width}×${height}${artifactId ? `，产物 \`/v1/artifacts/${artifactId}\`` : ''}）。如需连续实时控屏，请运行 \`/skydive start\`。`;
			}
			if (command === 'browser') {
				const url = rawArgs.trim();
				if (!url) {
					return '用法：`/browser https://example.com`';
				}
				const navTool = builtinTools.getTools().find((t) => t.name === 'browser_navigate');
				const snapTool = builtinTools.getTools().find((t) => t.name === 'browser_snapshot');
				if (!navTool) {
					return 'Browser Use 工具未就绪。';
				}
				const normalizedUrl = /^https?:\/\//i.test(url) ? url : `https://${url}`;
				const navRes = (await navTool.handler({ url: normalizedUrl })) as Record<string, unknown>;
				let snippet = '';
				if (snapTool) {
					const snapRes = (await snapTool.handler({ maxChars: 1200 })) as Record<string, unknown>;
					const snapshotText =
						typeof snapRes.snapshot === 'string'
							? snapRes.snapshot
							: typeof snapRes.text === 'string'
								? snapRes.text
								: '';
					if (snapshotText) {
						snippet = `\n\n\`\`\`text\n${snapshotText.slice(0, 800)}\n\`\`\``;
					}
				}
				return `Browser Use 已打开 ${normalizedUrl}${typeof navRes.title === 'string' ? `（${navRes.title}）` : ''}。${snippet}`;
			}
			return undefined;
		},
	});
	const auth = new RemoteAuthManager({
		masterToken,
		storageDir: args.storageDir,
	});

	await Promise.all([auth.init(), contextHub.init(), swarm.init(), builtinTools.init()]);

	const handle = createDaemonServer({
		workspaceRoot,
		masterToken,
		storageDir: args.storageDir,
		swarm,
		contextHub,
		runtimes,
		auth,
		extraTools: builtinTools.getTools(),
		toolPacksHealth: () => builtinTools.getHealth(),
		listArtifacts: () => builtinTools.listArtifacts(),
		readArtifact: (id) => builtinTools.readArtifactFile(id),
		skydive: skydiveAdapter,
		pwaDir: args.pwaDir,
		allowRemote: args.allowRemote,
	});

	broadcasters.context = (event) =>
		handle.wsHub.broadcastEvent('context', 'context.updated', event);
	broadcasters.board = (msg) => handle.wsHub.broadcastEvent('swarm', 'swarm.message', msg);
	broadcasters.snapshot = (snap) => handle.wsHub.broadcastEvent('swarm', 'swarm.snapshot', snap);
	broadcasters.delta = (delta) => handle.wsHub.broadcastEvent('chat', 'member.delta', delta);
	broadcasters.skydiveBinary = (sessionId, frameBuffer) =>
		handle.wsHub.broadcastBinary(sessionId, frameBuffer);
	broadcasters.skydiveEvent = (type, payload) =>
		handle.wsHub.broadcastEvent('skydive', type, payload);

	const listenOn = (port: number) =>
		new Promise<void>((resolve, reject) => {
			const onError = (err: NodeJS.ErrnoException) => {
				handle.server.removeListener('listening', onListening);
				reject(err);
			};
			const onListening = () => {
				handle.server.removeListener('error', onError);
				resolve();
			};
			handle.server.once('error', onError);
			handle.server.once('listening', onListening);
			handle.server.listen(port, args.host);
		});

	try {
		await listenOn(args.port);
	} catch (error) {
		if (
			!args.portExplicit &&
			args.port !== 0 &&
			(error as NodeJS.ErrnoException).code === 'EADDRINUSE'
		) {
			await listenOn(0);
		} else {
			throw error;
		}
	}

	const addr = handle.server.address();
	const actualPort = addr && typeof addr !== 'string' ? addr.port : args.port;

	// Single-line JSON ready handshake for Tauri DaemonManager & external supervisors
	process.stdout.write(
		`${JSON.stringify({
			type: 'ready',
			port: actualPort,
			host: args.host,
			pid: process.pid,
			workspaceRoot,
		})}\n`,
	);

	const shutdown = async () => {
		await handle.dispose();
		await builtinTools.dispose();
		await swarm.dispose();
		await runtimes.disposeAll();
		process.exit(0);
	};

	for (const signal of ['SIGINT', 'SIGTERM'] as const) {
		process.once(signal, () => {
			void shutdown();
		});
	}
}

const isMain =
	typeof process.argv[1] === 'string' &&
	(process.argv[1].endsWith('main.ts') ||
		process.argv[1].endsWith('main.js') ||
		process.argv[1].endsWith('codewiz-daemon.cjs') ||
		process.argv[1].endsWith('codewiz-daemon.js'));

if (isMain) {
	void startDaemonCli().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}
