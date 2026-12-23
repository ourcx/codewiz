import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	resolve: {
		alias: {
			'@codewiz/shared': fileURLToPath(new URL('./packages/shared/src/index.ts', import.meta.url)),
			'@codewiz/tools': fileURLToPath(new URL('./packages/tools/src/index.ts', import.meta.url)),
			'@codewiz/ui': fileURLToPath(new URL('./packages/ui/src/index.ts', import.meta.url)),
		},
	},
	test: {
		environment: 'node',
		testTimeout: 15_000,
		include: ['src/**/*.spec.ts', 'packages/**/*.spec.ts'],
	},
});
