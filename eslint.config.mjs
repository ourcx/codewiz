import js from '@eslint/js';
import eslintConfigPrettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
	{
		ignores: [
			'**/dist/**',
			'**/target/**',
			'apps/desktop-tauri/src-tauri/**',
			'out/**',
			'node_modules/**',
			'.vscode-test/**',
			'**/*.d.ts',
		],
	},
	{
		files: ['**/*.{js,mjs,cjs}'],
		...js.configs.recommended,
		languageOptions: {
			ecmaVersion: 'latest',
			sourceType: 'module',
			globals: {
				...globals.node,
			},
		},
	},
	...tseslint.configs.recommended,
	{
		files: ['**/*.{ts,tsx}'],
		languageOptions: {
			ecmaVersion: 'latest',
			sourceType: 'module',
			parserOptions: {
				ecmaFeatures: {
					jsx: true,
				},
			},
			globals: {
				...globals.browser,
				...globals.node,
			},
		},
		rules: {
			'@typescript-eslint/consistent-type-imports': [
				'warn',
				{
					prefer: 'type-imports',
					fixStyle: 'inline-type-imports',
				},
			],
			'@typescript-eslint/no-explicit-any': 'off',
			'@typescript-eslint/no-unused-vars': [
				'warn',
				{
					argsIgnorePattern: '^_',
					varsIgnorePattern: '^_',
				},
			],
			curly: ['warn', 'all'],
			eqeqeq: ['warn', 'always'],
			'no-console': [
				'warn',
				{
					allow: ['warn', 'error'],
				},
			],
			'no-throw-literal': 'warn',
		},
	},
	{
		files: ['src/test/**/*.ts'],
		languageOptions: {
			globals: {
				...globals.mocha,
				...globals.node,
			},
		},
	},
	eslintConfigPrettier,
);
