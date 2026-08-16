import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { failedSubAgentResult } from './contract.js';
import type { SubAgentEvidence, SubAgentRunRequest, SubAgentRunResult } from './types.js';

const MAX_LEDGER_CHARS = 200_000;

export class EvidenceLedger {
	private corpus = '';

	constructor(request: SubAgentRunRequest) {
		this.record(request.focusFiles);
		this.record(request.sharedContext.editorContext?.fileName);
		this.record(request.sharedContext.editorContext?.content);
	}

	record(value: unknown): void {
		if (value === undefined || this.corpus.length >= MAX_LEDGER_CHARS) {
			return;
		}
		const serialized = safeSerialize(value);
		this.corpus += `\n${serialized.slice(0, MAX_LEDGER_CHARS - this.corpus.length)}`;
	}

	observed(ref: string): boolean {
		const candidates = [ref, stripFileLocation(ref), path.normalize(stripFileLocation(ref))].filter(
			Boolean,
		);
		return candidates.some((candidate) => this.corpus.includes(candidate));
	}
}

export async function enforceEvidenceProvenance(
	result: SubAgentRunResult,
	ledger: EvidenceLedger,
	workspaceRoot: string,
): Promise<SubAgentRunResult> {
	for (const evidence of result.evidence) {
		const reason = await validateEvidence(evidence, ledger, workspaceRoot);
		if (reason) {
			return failedSubAgentResult(reason, {
				tokensUsed: result.meta.tokens_used,
				stepsUsed: result.meta.steps_used,
			});
		}
	}
	return result;
}

async function validateEvidence(
	evidence: SubAgentEvidence,
	ledger: EvidenceLedger,
	workspaceRoot: string,
): Promise<string | undefined> {
	if (!ledger.observed(evidence.ref)) {
		return `evidence was not observed in tool or input context: ${evidence.ref}`;
	}
	if (evidence.type !== 'file') {
		return undefined;
	}

	const rawPath = stripFileLocation(evidence.ref).replace(/^file:\/\//, '');
	const candidate = path.isAbsolute(rawPath)
		? path.resolve(rawPath)
		: path.resolve(workspaceRoot, rawPath);
	try {
		const [realRoot, realCandidate, stat] = await Promise.all([
			fs.realpath(workspaceRoot),
			fs.realpath(candidate),
			fs.stat(candidate),
		]);
		const relative = path.relative(realRoot, realCandidate);
		if (relative.startsWith('..') || path.isAbsolute(relative)) {
			return `file evidence escapes workspace: ${evidence.ref}`;
		}
		if (!stat.isFile()) {
			return `file evidence is not a file: ${evidence.ref}`;
		}
	} catch {
		return `file evidence does not exist: ${evidence.ref}`;
	}
	return undefined;
}

function stripFileLocation(ref: string): string {
	return ref.replace(/#L\d+(?:-L\d+)?$/, '').replace(/:L?\d+(?:-L?\d+)?$/, '');
}

function safeSerialize(value: unknown): string {
	if (typeof value === 'string') {
		return value;
	}
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}
