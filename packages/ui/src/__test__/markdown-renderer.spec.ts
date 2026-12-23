import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Theme } from '@radix-ui/themes';
import { describe, expect, it } from 'vitest';
import type { SwarmMessageItem } from '../models/workbench.js';
import {
	ChatFeed,
	MarkdownRenderer,
	UnifiedComposer,
	isLikelyFileReference,
	parseInlineMarkdown,
	parseMarkdownBlocks,
} from '../views/index.js';

describe('@codewiz/ui MarkdownRenderer', () => {
	it('recognizes code/doc file references accurately while rejecting non-files', () => {
		expect(isLikelyFileReference('engine.ts')).toBe(true);
		expect(isLikelyFileReference('daemon.rs')).toBe(true);
		expect(isLikelyFileReference('AppShell.tsx')).toBe(true);
		expect(isLikelyFileReference('style.module.css')).toBe(true);
		expect(isLikelyFileReference('package.json')).toBe(true);
		expect(isLikelyFileReference('packages/ui/src/views/swarm/ChatFeed.tsx:42')).toBe(true);
		expect(isLikelyFileReference('README.md#L10-L20')).toBe(true);

		expect(isLikelyFileReference('console.log')).toBe(false);
		expect(isLikelyFileReference('v1.2')).toBe(false);
		expect(isLikelyFileReference('127.0.0.1')).toBe(false);
		expect(isLikelyFileReference('https://example.com/app.ts')).toBe(false);
		expect(isLikelyFileReference('npm run test')).toBe(false);
		expect(isLikelyFileReference('notes.unknown')).toBe(false);
	});

	it('parses headings, lists, blockquotes, hr, and fenced code blocks (including streaming fences)', () => {
		const md = [
			'# 架构总览',
			'## 执行步骤',
			'### 细节检查',
			'',
			'> 优先验证 `daemon.rs` 与 `engine.ts` 的协议一致性。',
			'',
			'- 修改 AppShell.tsx 布局',
			'- 更新 `style.module.css` 样式',
			'',
			'1. 运行 `tsc --noEmit`',
			'2. 运行测试并回报 @coordinator #12',
			'',
			'---',
			'',
			'```tsx',
			'export const ready = true;',
			'```',
			'',
			'```rs',
			'fn main() {',
		].join('\n');

		const blocks = parseMarkdownBlocks(md);
		expect(blocks.map((b) => b.kind)).toEqual([
			'heading',
			'heading',
			'heading',
			'blockquote',
			'list',
			'list',
			'hr',
			'code',
			'code',
		]);

		const [h1, h2, h3, quote, ul, ol, , tsxBlock, streamingRsBlock] = blocks;
		expect(h1).toMatchObject({ kind: 'heading', level: 1 });
		expect(h2).toMatchObject({ kind: 'heading', level: 2 });
		expect(h3).toMatchObject({ kind: 'heading', level: 3 });
		expect(quote).toMatchObject({ kind: 'blockquote' });
		expect(ul).toMatchObject({ kind: 'list', ordered: false });
		if (ul.kind === 'list') {
			expect(ul.items).toHaveLength(2);
		}
		expect(ol).toMatchObject({ kind: 'list', ordered: true });
		if (ol.kind === 'list') {
			expect(ol.items).toHaveLength(2);
		}
		expect(tsxBlock).toEqual({
			kind: 'code',
			lang: 'tsx',
			code: 'export const ready = true;',
		});
		expect(streamingRsBlock).toEqual({
			kind: 'code',
			lang: 'rs',
			code: 'fn main() {',
		});
	});

	it('parses inline file pills, inline code, emphasis, @mentions, #seq, and safe links', () => {
		const nodes = parseInlineMarkdown(
			'请 @verifier 检查 **核心文件** `packages/ui/src/views/swarm/ChatFeed.tsx:18`、裸路径 daemon.rs、命令 `pnpm test`、*斜体*、参考 #42，忽略 dev@example.com 与 [bad](javascript:alert(1))。',
		);

		expect(nodes.some((n) => n.kind === 'mention' && n.target === 'verifier')).toBe(true);
		expect(nodes.some((n) => n.kind === 'strong')).toBe(true);
		expect(
			nodes.some(
				(n) =>
					n.kind === 'fileRef' &&
					n.dir === 'packages/ui/src/views/swarm/' &&
					n.base === 'ChatFeed.tsx' &&
					n.suffix === ':18',
			),
		).toBe(true);
		expect(nodes.some((n) => n.kind === 'fileRef' && n.base === 'daemon.rs')).toBe(true);
		expect(nodes.some((n) => n.kind === 'code' && n.value === 'pnpm test')).toBe(true);
		expect(nodes.some((n) => n.kind === 'em')).toBe(true);
		expect(nodes.some((n) => n.kind === 'seqRef' && n.seq === 42)).toBe(true);
		expect(nodes.some((n) => n.kind === 'mention' && n.target === 'example')).toBe(false);
		expect(nodes.some((n) => n.kind === 'link')).toBe(false);
	});

	it('renders file pills with colorful FileTypeIcon badges, code cards, and chips to static markup', () => {
		const html = renderToStaticMarkup(
			React.createElement(MarkdownRenderer, {
				content: [
					'## 变更摘要',
					'已更新 `engine.ts`、`daemon.rs`、`style.module.css` 与 package.json，请 @coordinator 查收 #34。',
					'',
					'```ts',
					'export const ok = 1;',
					'```',
				].join('\n'),
			}),
		);

		expect(html).toContain('<h2');
		expect(html).toContain('data-file-ref="engine.ts"');
		expect(html).toContain('data-file-ref="daemon.rs"');
		expect(html).toContain('data-file-ref="style.module.css"');
		expect(html).toContain('data-file-ref="package.json"');
		expect(html).toContain('>TS<');
		expect(html).toContain('>RS<');
		expect(html).toContain('>CSS<');
		expect(html).toContain('>{}<');
		expect(html).toContain('@coordinator');
		expect(html).toContain('#34');
		expect(html).toContain('aria-label="复制代码"');
		expect(html).toContain('export const ok = 1;');
	});

	it('renders Antigravity empty welcome stage, conversation stream, and branded composer', () => {
		const emptyHtml = renderToStaticMarkup(
			React.createElement(
				Theme,
				null,
				React.createElement(ChatFeed, {
					messages: [],
					onQuickPrompt: () => {},
				}),
			),
		);
		expect(emptyHtml).toContain('今天想推进哪项工作？');
		expect(emptyHtml).toContain('data-engine-badge="pi"');
		expect(emptyHtml).toContain('data-engine-badge="codex"');
		expect(emptyHtml).toContain('data-engine-badge="gemini"');
		expect(emptyHtml).toContain('data-engine-badge="traex"');

		const messages: SwarmMessageItem[] = [
			{
				seq: 1,
				id: 'm-user',
				channelId: 'general',
				author: 'user',
				kind: 'post',
				text: '检查 engine.ts',
				mentions: [],
				refs: [],
				timestamp: Date.now(),
			},
			{
				seq: 2,
				id: 'm-sys',
				channelId: 'general',
				author: 'system',
				kind: 'system',
				text: '已自动降级到本地 Pi 引擎',
				mentions: [],
				refs: [],
				timestamp: Date.now(),
			},
			{
				seq: 3,
				id: 'm-ai',
				channelId: 'general',
				author: 'coordinator',
				kind: 'post',
				text: '已检查 `engine.ts`，状态正常。',
				mentions: [],
				refs: [],
				timestamp: Date.now(),
			},
		];

		const feedHtml = renderToStaticMarkup(
			React.createElement(
				Theme,
				null,
				React.createElement(ChatFeed, {
					messages,
					onOpenSwarm: () => {},
				}),
			),
		);
		expect(feedHtml).toContain('查看蜂巢');
		expect(feedHtml).toContain('data-avatar-preset="coordinator"');
		expect(feedHtml).toContain('data-file-ref="engine.ts"');

		const composerHtml = renderToStaticMarkup(
			React.createElement(
				Theme,
				null,
				React.createElement(UnifiedComposer, {
					members: [],
					channels: [],
					recentMessages: [],
					attachments: [{ id: 'a1', kind: 'file', label: 'AppShell.tsx', path: 'AppShell.tsx' }],
					onSend: () => {},
				}),
			),
		);
		expect(composerHtml).toContain('data-selected-backend="pi"');
		expect(composerHtml).toContain('>TS<');
		expect(composerHtml).toContain('aria-label="发送"');
	});
});
