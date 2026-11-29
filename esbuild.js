import esbuild from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/**
 * @type {import('esbuild').Plugin}
 */
const esbuildProblemMatcherPlugin = {
	name: 'esbuild-problem-matcher',

	setup(build) {
		build.onStart(() => {
			console.log('[watch] build started');
		});
		build.onEnd((result) => {
			result.errors.forEach(({ text, location }) => {
				console.error(`✘ [ERROR] ${text}`);
				console.error(`    ${location.file}:${location.line}:${location.column}:`);
			});
			console.log('[watch] build finished');
		});
	},
};

const sharedOptions = {
	bundle: true,
	minify: production,
	sourcemap: !production,
	sourcesContent: false,
	logLevel: 'silent',
	plugins: [esbuildProblemMatcherPlugin],
};

async function ensureNodePtyAvailable() {
	// node-pty 需要连同 package 本身和 prebuilds 一起出现在扩展运行目录里。
	// 开发态下 VS Code 会直接从工作区读取代码，因此只要 node_modules/node-pty 存在即可；
	// 这里额外做一次显式校验，避免“打包已改但依赖没装好”时问题只在运行时暴露。
	const nodePtyDir = path.resolve('node_modules/node-pty');
	await fs.access(nodePtyDir);
}

async function main() {
	await ensureNodePtyAvailable();
	const contexts = await Promise.all([
		esbuild.context({
			...sharedOptions,
			entryPoints: ['src/extension.ts'],
			format: 'cjs',
			platform: 'node',
			outfile: 'dist/extension.js',
			// node-pty 包含 pty.node 这类原生模块，不能被 esbuild 打进单文件 bundle。
			// 保持 external 后，运行时会从 node_modules/node-pty 按自身逻辑加载 prebuilds。
			external: ['vscode', 'node-pty'],
		}),
		esbuild.context({
			...sharedOptions,
			entryPoints: ['src/agent/tasks/serviceMain.ts'],
			format: 'cjs',
			platform: 'node',
			outfile: 'dist/task-service.js',
		}),
		esbuild.context({
			...sharedOptions,
			entryPoints: ['src/webview/main.tsx'],
			format: 'iife',
			platform: 'browser',
			outfile: 'dist/webview/main.js',
		}),
		esbuild.context({
			...sharedOptions,
			entryPoints: ['src/webview/workbench/main.tsx'],
			format: 'iife',
			platform: 'browser',
			outfile: 'dist/webview/workbench.js',
		}),
	]);

	if (watch) {
		await Promise.all(contexts.map((ctx) => ctx.watch()));
	} else {
		await Promise.all(contexts.map((ctx) => ctx.rebuild()));
		await Promise.all(contexts.map((ctx) => ctx.dispose()));
	}
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
