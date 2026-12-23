import { realpath, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { TaskManager } from './manager.js';
import { TraexTaskExecutor } from '../executors/traex.js';
import { PiTaskExecutor } from '../executors/pi.js';
import { CodexTaskExecutor } from '../executors/codex/index.js';
import { createTaskServer } from './service.js';

async function main() {
	const [project, storage, requestedPort = '4876'] = process.argv.slice(2);
	const port = Number(requestedPort);
	if (!project || !storage || !Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error('用法：node dist/task-service.js <项目目录> <状态目录> [端口]');
	}
	const workspaceRoot = await realpath(project);
	if (!(await stat(workspaceRoot)).isDirectory()) {
		throw new Error('项目路径必须是目录。');
	}
	const manager = new TaskManager({
		executor: new CodexTaskExecutor({ codexBinary: process.env.CODEWIZ_CODEX_PATH }),
		additionalExecutors: [new TraexTaskExecutor(), new PiTaskExecutor()],
		storageDir: resolve(storage),
	});
	const server = createTaskServer(manager, workspaceRoot, process.env.CODEWIZ_TASK_TOKEN ?? '');
	await manager.init();
	server.listen(port, '127.0.0.1', () => {
		process.stdout.write(`CodeWiz 任务服务已监听 127.0.0.1:${port}，项目：${workspaceRoot}\n`);
	});
	server.once('close', () => manager.dispose());
	for (const signal of ['SIGINT', 'SIGTERM'] as const) {
		process.once(signal, () => server.close());
	}
}

void main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
});
