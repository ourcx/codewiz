import { createHash } from 'node:crypto';
import type { Range, TextDocument } from 'vscode';
import type { EditorContextEntry } from './webview.js';

const MAX_EDITOR_CONTEXTS = 8;
export const MAX_EDITOR_CONTEXT_CHARS = 16_000;
export const MAX_CHAT_CONTEXT_CHARS = 32_000;

export function editorDocumentHash(text: string) {
	return createHash('sha256').update(text).digest('hex');
}

export function editorContextLimit(count: number) {
	return Math.min(
		MAX_EDITOR_CONTEXT_CHARS,
		Math.floor(MAX_CHAT_CONTEXT_CHARS / Math.max(1, count)),
	);
}

export class EditorContextStore {
	entries: EditorContextEntry[] = [];

	add(document: TextDocument, selection?: Range) {
		const uri = document.uri.toString();
		const id = selection
			? `${uri}#${selection.start.line}:${selection.start.character}-${selection.end.line}:${selection.end.character}`
			: uri;
		if (
			!this.entries.some((entry) => entry.id === id) &&
			this.entries.length >= MAX_EDITOR_CONTEXTS
		) {
			throw new Error(`最多可附加 ${MAX_EDITOR_CONTEXTS} 条上下文，请先移除一条。`);
		}
		const fullText = document.getText();
		const content = selection ? document.getText(selection) : fullText;
		const entry: EditorContextEntry = {
			id,
			type: selection ? 'selectedCode' : 'currentFile',
			title: selection ? '代码选区' : '文件',
			fileName: document.fileName,
			language: document.languageId,
			content: content.slice(0, MAX_EDITOR_CONTEXT_CHARS),
			lineStart: selection ? selection.start.line + 1 : undefined,
			lineEnd: selection
				? Math.max(selection.start.line + 1, selection.end.line + (selection.end.character ? 1 : 0))
				: undefined,
			dirty: document.isDirty,
			documentUri: uri,
			documentHash: editorDocumentHash(fullText),
			truncated: content.length > MAX_EDITOR_CONTEXT_CHARS,
		};
		// 同一文件或选区重新添加后刷新它的快照，保留其他附件。
		this.entries = [...this.entries.filter((item) => item.id !== id), entry];
	}

	remove(id: string) {
		this.entries = this.entries.filter((entry) => entry.id !== id);
	}

	clear() {
		this.entries = [];
	}
}
