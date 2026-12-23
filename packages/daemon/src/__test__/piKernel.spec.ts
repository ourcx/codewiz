import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LfJsonlParser, PiRuntimeKernel } from '../runtime/pi-kernel.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codewiz-pi-kernel-'));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
});

describe('LfJsonlParser (strict LF-only framing)', () => {
	it('preserves U+2028 and U+2029 inside JSON string values and handles chunked CRLF/LF input', () => {
		const parser = new LfJsonlParser();
		const records: Array<Record<string, unknown>> = [];
		const payloadWithUnicodeSeps = JSON.stringify({
			type: 'message_update',
			text: 'line1\u2028line2\u2029end',
		});
		const second = JSON.stringify({ type: 'agent_settled' });
		const combined = `${payloadWithUnicodeSeps}\r\n${second}\n`;

		// Feed in awkward byte slices splitting right inside multi-byte UTF-8 sequences
		const buf = Buffer.from(combined, 'utf8');
		parser.push(buf.subarray(0, 17), (rec) => records.push(rec));
		parser.push(buf.subarray(17, 45), (rec) => records.push(rec));
		parser.push(buf.subarray(45), (rec) => records.push(rec));

		expect(records).toEqual([
			{ type: 'message_update', text: 'line1\u2028line2\u2029end' },
			{ type: 'agent_settled' },
		]);
	});
});

describe('PiRuntimeKernel (RPC subprocess lifecycle)', () => {
	it('runs prompt, steer, set_model, fork, and waits for agent_settled (not agent_end)', async () => {
		const dir = await makeTempDir();
		const mockScript = path.join(dir, 'mock-pi.mjs');
		await fs.writeFile(
			mockScript,
			`
import process from 'node:process';
const args = process.argv.slice(2);
const forkIdx = args.indexOf('--fork');
const forkedFrom = forkIdx >= 0 ? args[forkIdx + 1] : null;
const sessionFile = forkedFrom ? '/tmp/forked-session.jsonl' : '/tmp/root-session.jsonl';
let currentModel = 'default-model';
let steered = [];
let buf = Buffer.alloc(0);

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  let idx;
  while ((idx = buf.indexOf(0x0a)) >= 0) {
    const line = buf.subarray(0, idx).toString('utf8').replace(/\\r$/, '');
    buf = buf.subarray(idx + 1);
    if (!line.trim()) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === 'get_state') {
      emit({ id: cmd.id, type: 'response', command: 'get_state', success: true, data: { sessionFile, sessionId: 'pi_sess_1' } });
    } else if (cmd.type === 'set_model') {
      currentModel = (cmd.provider ? cmd.provider + '/' : '') + cmd.modelId;
      emit({ id: cmd.id, type: 'response', command: 'set_model', success: true, data: { id: currentModel } });
    } else if (cmd.type === 'steer') {
      steered.push(cmd.message);
      emit({ id: cmd.id, type: 'response', command: 'steer', success: true, data: { disposition: 'queued' } });
    } else if (cmd.type === 'prompt') {
      emit({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
      emit({ type: 'tool_execution_start', toolCallId: 'tc_1', toolName: 'bash', args: { command: 'echo ok' } });
      emit({ type: 'tool_execution_end', toolCallId: 'tc_1', toolName: 'bash', isError: false, result: { output: 'ok' } });
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Part1\\u2028' } });
      emit({ type: 'agent_end', messages: [{ role: 'assistant', content: 'Part1\\u2028' }] });
      setTimeout(() => {
        const finalText = 'Part1\\u2028Part2 model=' + currentModel + (forkedFrom ? ' fork=' + forkedFrom : '') + (steered.length ? ' steered=' + steered.join(',') : '');
        emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Part2' } });
        emit({ type: 'message_end', message: { role: 'assistant', content: finalText } });
        emit({ type: 'agent_settled' });
      }, 40);
    } else if (cmd.type === 'abort') {
      emit({ id: cmd.id, type: 'response', command: 'abort', success: true });
      emit({ type: 'agent_settled' });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`,
			'utf8',
		);

		const kernel = new PiRuntimeKernel({
			binary: process.execPath,
			extraArgs: [mockScript],
			sessionDir: path.join(dir, 'sessions'),
		});

		try {
			const handle = await kernel.startSession({
				sessionId: 'sess_1',
				cwd: dir,
			});
			expect(handle.sessionRef).toBe('/tmp/root-session.jsonl');

			await kernel.switchModel('sess_1', 'anthropic/claude-sonnet-4');

			const deltas: string[] = [];
			const tools: string[] = [];
			const turnPromise = kernel.sendPrompt('sess_1', 'hello pi', {
				onTextDelta: (d) => deltas.push(d),
				onToolStart: (t) => tools.push(`start:${t.name}`),
				onToolEnd: (t) => tools.push(`end:${t.name}`),
			});

			// Send steer before agent_settled fires
			await new Promise((r) => setTimeout(r, 10));
			const steerRes = await kernel.steer('sess_1', 'keep concise');
			expect(steerRes.accepted).toBe(true);

			const result = await turnPromise;
			expect(result.status).toBe('completed');
			expect(result.text).toContain('Part1\u2028Part2');
			expect(result.text).toContain('model=anthropic/claude-sonnet-4');
			expect(result.text).toContain('steered=keep concise');
			expect(deltas.join('')).toBe('Part1\u2028Part2');
			expect(tools).toEqual(['start:bash', 'end:bash']);

			// Fork session from root sessionRef
			const forked = await kernel.forkSession(handle.sessionRef!, {
				sessionId: 'sess_fork',
				cwd: dir,
			});
			expect(forked.sessionRef).toBe('/tmp/forked-session.jsonl');
			const forkRes = await kernel.sendPrompt('sess_fork', 'continue');
			expect(forkRes.text).toContain('fork=/tmp/root-session.jsonl');
		} finally {
			await kernel.dispose();
		}
	});
});
