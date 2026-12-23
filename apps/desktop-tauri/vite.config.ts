import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(currentDir, '../..');
const uiSrcDir = path.resolve(repoRoot, 'packages/ui/src');
const sharedSrcDir = path.resolve(repoRoot, 'packages/shared/src');

const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
	plugins: [react()],
	clearScreen: false,
	envPrefix: ['VITE_', 'TAURI_ENV_'],
	resolve: {
		alias: [
			{
				find: '@codewiz/ui/tokens',
				replacement: path.resolve(uiSrcDir, 'tokens/index.css'),
			},
			{
				find: /^@codewiz\/ui\/(.*)$/,
				replacement: `${uiSrcDir}/$1`,
			},
			{
				find: '@codewiz/ui',
				replacement: path.resolve(uiSrcDir, 'index.ts'),
			},
			{
				find: /^@codewiz\/shared\/(.*)$/,
				replacement: `${sharedSrcDir}/$1`,
			},
			{
				find: '@codewiz/shared',
				replacement: path.resolve(sharedSrcDir, 'index.ts'),
			},
		],
	},
	server: {
		port: 1420,
		strictPort: true,
		host: host || '127.0.0.1',
		hmr: host
			? {
					protocol: 'ws',
					host,
					port: 1421,
				}
			: undefined,
		fs: {
			allow: [repoRoot],
		},
		watch: {
			ignored: ['**/src-tauri/**'],
		},
	},
	build: {
		target: process.env.TAURI_ENV_PLATFORM === 'windows' ? 'chrome105' : 'safari15',
		minify: !process.env.TAURI_ENV_DEBUG ? 'esbuild' : false,
		sourcemap: Boolean(process.env.TAURI_ENV_DEBUG),
		outDir: 'dist',
	},
});
