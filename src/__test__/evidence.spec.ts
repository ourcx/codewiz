import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { enforceEvidenceProvenance, EvidenceLedger } from '../agent/subAgent/evidence.js';
import type { SubAgentRunRequest, SubAgentRunResult } from '../agent/subAgent/types.js';

const createdDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(
		createdDirectories
			.splice(0)
			.map((directory) => fs.rm(directory, { recursive: true, force: true })),
	);
});

describe('sub-agent evidence provenance', () => {
	it('accepts an observed file that exists in the workspace', async () => {
		const workspaceRoot = await createWorkspace();
		const ref = 'src/auth.ts:1';
		await writeFile(workspaceRoot, 'src/auth.ts', 'export const auth = true;\n');
		const request = createRequest(workspaceRoot, ['src/auth.ts']);
		const result = await enforceEvidenceProvenance(
			createResult(ref),
			new EvidenceLedger(request),
			workspaceRoot,
		);

		expect(result.status).toBe('ok');
	});

	it('rejects evidence that was not observed in tool or input context', async () => {
		const workspaceRoot = await createWorkspace();
		await writeFile(workspaceRoot, 'src/hidden.ts', 'export const hidden = true;\n');
		const result = await enforceEvidenceProvenance(
			createResult('src/hidden.ts:1'),
			new EvidenceLedger(createRequest(workspaceRoot, [])),
			workspaceRoot,
		);

		expect(result.status).toBe('failed');
		expect(result.meta.reason).toContain('was not observed');
	});

	it('rejects observed file evidence that does not exist', async () => {
		const workspaceRoot = await createWorkspace();
		const result = await enforceEvidenceProvenance(
			createResult('src/missing.ts:1'),
			new EvidenceLedger(createRequest(workspaceRoot, ['src/missing.ts'])),
			workspaceRoot,
		);

		expect(result.status).toBe('failed');
		expect(result.meta.reason).toContain('does not exist');
	});
});

async function createWorkspace(): Promise<string> {
	const directory = await fs.mkdtemp(path.join(process.cwd(), '.test-subagent-'));
	createdDirectories.push(directory);
	return directory;
}

async function writeFile(root: string, relativePath: string, content: string): Promise<void> {
	const file = path.join(root, relativePath);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content, 'utf8');
}

function createRequest(workspaceRoot: string, focusFiles: string[]): SubAgentRunRequest {
	return {
		task: 'inspect auth',
		focusFiles,
		permissionMode: 'plan',
		sharedContext: { workspaceRoot },
		signal: new AbortController().signal,
	};
}

function createResult(ref: string): SubAgentRunResult {
	return {
		status: 'ok',
		result: {
			summary: 'Authentication was inspected.',
			findings: ['Auth module exists.'],
			decisions: [],
			next_steps: [],
		},
		evidence: [{ type: 'file', ref }],
		meta: {
			confidence: 0.8,
			tokens_used: 10,
			steps_used: 1,
		},
	};
}
