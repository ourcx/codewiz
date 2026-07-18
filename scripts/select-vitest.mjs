import { readdirSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { resolve, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const searchRoot = resolve(rootDir, 'src');
const ignoredDirectories = new Set(['node_modules', 'dist', 'out']);

function findSpecFiles(directory) {
	const entries = readdirSync(directory, { withFileTypes: true });
	const files = [];

	for (const entry of entries) {
		if (entry.isDirectory()) {
			if (!ignoredDirectories.has(entry.name)) {
				files.push(...findSpecFiles(resolve(directory, entry.name)));
			}
			continue;
		}

		if (entry.isFile() && entry.name.endsWith('.spec.ts')) {
			files.push(resolve(directory, entry.name));
		}
	}

	return files.sort((left, right) => left.localeCompare(right));
}

function parseSelection(input, totalCount) {
	const trimmed = input.trim().toLowerCase();
	if (!trimmed || trimmed === 'a' || trimmed === 'all') {
		return null;
	}

	const indexes = trimmed.split(',').map((part) => Number.parseInt(part.trim(), 10));
	if (indexes.some((index) => Number.isNaN(index) || index < 1 || index > totalCount)) {
		throw new Error('输入无效，请输入序号，例如 `1`、`1,2`，或直接回车运行全部测试。');
	}

	return [...new Set(indexes)];
}

async function main() {
	const specFiles = findSpecFiles(searchRoot);
	if (specFiles.length === 0) {
		console.error('没有找到可运行的 Vitest 用例（*.spec.ts）。');
		process.exit(1);
	}

	console.log('可选测试文件：');
	for (const [index, filePath] of specFiles.entries()) {
		console.log(`${index + 1}. ${relative(rootDir, filePath)}`);
	}
	console.log('');
	console.log('输入序号运行指定测试，多个用逗号分隔；直接回车或输入 all 运行全部。');

	const rl = createInterface({
		input: process.stdin,
		output: process.stdout,
	});

	try {
		const answer = await rl.question('请选择要运行的测试: ');
		const selectedIndexes = parseSelection(answer, specFiles.length);
		const selectedFiles = selectedIndexes
			? selectedIndexes.map((index) => specFiles[index - 1])
			: specFiles;

		const displayFiles = selectedFiles.map((filePath) => relative(rootDir, filePath));
		console.log(`\n开始运行 ${displayFiles.length} 个测试文件:`);
		for (const file of displayFiles) {
			console.log(`- ${file}`);
		}
		console.log('');

		const result = spawnSync('pnpm', ['exec', 'vitest', 'run', ...selectedFiles], {
			cwd: rootDir,
			stdio: 'inherit',
		});

		if (result.error) {
			throw result.error;
		}

		process.exit(result.status ?? 1);
	} finally {
		rl.close();
	}
}

main().catch((error) => {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
});
