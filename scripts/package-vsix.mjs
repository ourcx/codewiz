import { spawnSync } from 'node:child_process';
import { chmod, copyFile, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));
const target = 'darwin-arm64';
const require = createRequire(import.meta.url);
const manifest = require('../package.json');

if (process.platform !== 'darwin' || process.arch !== 'arm64') {
	throw new Error(`当前发版支持 ${target}，请在 Apple Silicon macOS 上打包。`);
}

const stage = await mkdtemp(path.join(tmpdir(), 'codewiz-vsix-'));
const output = path.join(repo, 'dist', `${manifest.name}-${manifest.version}-${target}.vsix`);
const ptyManifest = require.resolve('node-pty/package.json');
const ptySource = path.dirname(ptyManifest);
const ptyTarget = path.join(stage, 'node_modules', 'node-pty');
const addonManifest = createRequire(ptyManifest).resolve('node-addon-api/package.json');

try {
	// 逐项复制运行时文件，避免把工作区配置、日志或开发依赖装进公开包。
	for (const file of [
		'README.md',
		'CHANGELOG.md',
		'dist/extension.js',
		'dist/task-service.js',
		'dist/webview/main.css',
		'dist/webview/main.js',
		'dist/webview/workbench.css',
		'dist/webview/workbench.js',
		'src/public/Wizard.png',
		manifest.icon,
	]) {
		const destination = path.join(stage, file);
		await mkdir(path.dirname(destination), { recursive: true });
		await copyFile(path.join(repo, file), destination);
	}
	await mkdir(path.join(ptyTarget, 'prebuilds'), { recursive: true });
	for (const file of ['LICENSE', 'package.json', 'lib', `prebuilds/${target}`]) {
		await cp(path.join(ptySource, file), path.join(ptyTarget, file), { recursive: true });
	}
	await cp(path.dirname(addonManifest), path.join(stage, 'node_modules', 'node-addon-api'), {
		recursive: true,
	});

	// npm 发布的 macOS 预编译包可能没有给 spawn-helper 设置执行位。
	const spawnHelper = path.join(ptyTarget, 'prebuilds', target, 'spawn-helper');
	await chmod(spawnHelper, 0o755);

	// VSCE 在临时目录中用 npm 解析依赖。运行时只把未内联的 node-pty 留给它。
	const packagedManifest = {
		...manifest,
		dependencies: { 'node-pty': manifest.dependencies['node-pty'] },
	};
	delete packagedManifest.scripts;
	delete packagedManifest.devDependencies;
	delete packagedManifest.overrides;
	await writeFile(path.join(stage, 'package.json'), JSON.stringify(packagedManifest, null, 2));
	await writeFile(path.join(stage, '.vscodeignore'), '**/*.map\n**/*.pdb\n');

	// 从实际要打包的文件加载 PTY，验证预编译模块和 spawn-helper 能配合运行。
	const pty = createRequire(path.join(stage, 'package.json'))('node-pty');
	await new Promise((resolve, reject) => {
		const terminal = pty.spawn('/bin/sh', ['-c', 'printf codewiz-pty-ok'], { cwd: stage });
		let output = '';
		const timeout = setTimeout(() => {
			terminal.kill();
			reject(new Error('打包前终端验证超时。'));
		}, 5000);
		terminal.onData((chunk) => {
			output += chunk;
		});
		terminal.onExit(({ exitCode }) => {
			clearTimeout(timeout);
			if (exitCode === 0 && output.includes('codewiz-pty-ok')) resolve();
			else reject(new Error(`打包前终端验证失败（${exitCode}）。`));
		});
	});

	const result = spawnSync(
		'npm',
		[
			'exec',
			'--yes',
			'--package=@vscode/vsce@4.1.1',
			'--',
			'vsce',
			'package',
			'--skip-license',
			'--target',
			target,
			'--out',
			output,
		],
		{ cwd: stage, stdio: 'inherit' },
	);
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error('VSCE 打包失败。');

	// 确认 ZIP 中的执行权限和 Marketplace ID，以防打包工具漏掉原生依赖。
	const packaged = spawnSync('unzip', ['-p', output, 'extension.vsixmanifest'], {
		encoding: 'utf8',
	});
	const entries = spawnSync('zipinfo', ['-l', output], { encoding: 'utf8' });
	if (
		packaged.status !== 0 ||
		!packaged.stdout.includes(`Publisher="${manifest.publisher}"`) ||
		!packaged.stdout.includes(`Id="${manifest.name}"`) ||
		!packaged.stdout.includes(`Version="${manifest.version}"`) ||
		!packaged.stdout.includes(`TargetPlatform="${target}"`) ||
		entries.status !== 0 ||
		!entries.stdout
			.split('\n')
			.some((line) => /^-rwx/.test(line) && line.endsWith(`/${target}/spawn-helper`))
	) {
		throw new Error('生成的 VSIX 缺少目标平台、扩展标识或可执行的终端组件。');
	}
} finally {
	await rm(stage, { recursive: true, force: true });
}
