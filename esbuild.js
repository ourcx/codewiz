import esbuild from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');
const daemonOnly = process.argv.includes('--daemon-only');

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
				if (location) {
					console.error(`    ${location.file}:${location.line}:${location.column}:`);
				}
			});
			console.log('[watch] build finished');
		});
	},
};

const workspaceAliases = {
	'@codewiz/shared': path.resolve('packages/shared/src/index.ts'),
	'@codewiz/tools': path.resolve('packages/tools/src/index.ts'),
	'@codewiz/ui': path.resolve('packages/ui/src/index.ts'),
};

const sharedOptions = {
	bundle: true,
	minify: production,
	sourcemap: !production,
	sourcesContent: false,
	logLevel: 'silent',
	alias: workspaceAliases,
	plugins: [esbuildProblemMatcherPlugin],
};

async function ensureNodePtyAvailable() {
	const nodePtyDir = path.resolve('node_modules/node-pty');
	await fs.access(nodePtyDir);
}

async function emitPwaStaticFiles() {
	const appDir = path.resolve('dist/app');
	await fs.mkdir(appDir, { recursive: true });
	const html = `<!doctype html>
<html lang="zh-CN">
<head>
	<meta charset="UTF-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
	<meta name="theme-color" content="#0f1218" />
	<title>CodeWiz Swarm Workbench</title>
	<link rel="manifest" href="/app/manifest.json" />
	<link rel="stylesheet" href="/app/app.css" />
</head>
<body>
	<div id="root"></div>
	<script src="/app/app.js"></script>
</body>
</html>
`;
	const manifest = {
		name: 'CodeWiz Swarm Workbench',
		short_name: 'CodeWiz',
		start_url: '/app/',
		display: 'standalone',
		background_color: '#0f1218',
		theme_color: '#0f1218',
	};
	await Promise.all([
		fs.writeFile(path.join(appDir, 'index.html'), html, 'utf8'),
		fs.writeFile(path.join(appDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8'),
	]);
}

async function main() {
	const daemonContext = esbuild.context({
		...sharedOptions,
		entryPoints: ['packages/daemon/src/gateway/main.ts'],
		format: 'cjs',
		platform: 'node',
		outfile: 'dist/codewiz-daemon.cjs',
		external: ['playwright-core', 'node-pty'],
	});

	if (daemonOnly) {
		const ctx = await daemonContext;
		await ctx.rebuild();
		await ctx.dispose();
		return;
	}

	await ensureNodePtyAvailable();
	await emitPwaStaticFiles();

	const contexts = await Promise.all([
		esbuild.context({
			...sharedOptions,
			entryPoints: ['src/extension.ts'],
			format: 'cjs',
			platform: 'node',
			outfile: 'dist/extension.js',
			external: ['vscode', 'node-pty'],
		}),
		esbuild.context({
			...sharedOptions,
			entryPoints: ['src/agent/tasks/serviceMain.ts'],
			format: 'cjs',
			platform: 'node',
			outfile: 'dist/task-service.js',
		}),
		daemonContext,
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
		esbuild.context({
			...sharedOptions,
			entryPoints: ['packages/ui/src/pwa/main.tsx'],
			format: 'iife',
			platform: 'browser',
			outfile: 'dist/app/app.js',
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
