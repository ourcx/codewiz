import React from 'react';
import clsx from 'clsx';
import { Check, Copy } from 'lucide-react';
import { FileTypeIcon, resolveFileTypeMeta } from '../../assets/index.js';
import styles from './markdown.module.css';

export type MarkdownInlineNode =
	| { kind: 'text'; value: string }
	| { kind: 'strong'; children: MarkdownInlineNode[] }
	| { kind: 'em'; children: MarkdownInlineNode[] }
	| { kind: 'code'; value: string }
	| { kind: 'fileRef'; path: string; dir: string; base: string; suffix: string }
	| { kind: 'link'; label: string; href: string }
	| { kind: 'mention'; target: string; raw: string }
	| { kind: 'seqRef'; seq: number; raw: string };

export type MarkdownBlock =
	| { kind: 'heading'; level: 1 | 2 | 3; children: MarkdownInlineNode[] }
	| { kind: 'paragraph'; lines: MarkdownInlineNode[][] }
	| { kind: 'code'; lang: string; code: string }
	| { kind: 'list'; ordered: boolean; items: MarkdownInlineNode[][] }
	| { kind: 'blockquote'; lines: MarkdownInlineNode[][] }
	| { kind: 'hr' };

export interface MarkdownRendererProps {
	content: string;
	className?: string;
	onMentionClick?: (target: string) => void;
	onSeqClick?: (seq: number) => void;
	onFileClick?: (path: string) => void;
}

const KNOWN_FILE_EXTENSIONS = new Set([
	'ts',
	'mts',
	'cts',
	'tsx',
	'js',
	'mjs',
	'cjs',
	'jsx',
	'rs',
	'css',
	'scss',
	'less',
	'json',
	'jsonc',
	'json5',
	'md',
	'mdx',
	'markdown',
	'html',
	'htm',
	'py',
	'go',
	'sh',
	'zsh',
	'bash',
	'yml',
	'yaml',
	'toml',
	'png',
	'jpg',
	'jpeg',
	'webp',
	'gif',
	'svg',
	'ico',
	'sql',
	'vue',
	'svelte',
	'lock',
	'swift',
	'kt',
	'java',
	'cpp',
	'c',
	'h',
	'rb',
]);

const CODE_LANG_TO_EXT: Record<string, string> = {
	ts: 'ts',
	typescript: 'ts',
	tsx: 'tsx',
	js: 'js',
	javascript: 'js',
	jsx: 'jsx',
	rs: 'rs',
	rust: 'rs',
	css: 'css',
	scss: 'scss',
	less: 'less',
	json: 'json',
	jsonc: 'jsonc',
	md: 'md',
	markdown: 'md',
	html: 'html',
	py: 'py',
	python: 'py',
	go: 'go',
	golang: 'go',
	sh: 'sh',
	shell: 'sh',
	bash: 'bash',
	zsh: 'zsh',
	yml: 'yml',
	yaml: 'yaml',
	toml: 'toml',
};

const FILE_EXT_GROUP = Array.from(KNOWN_FILE_EXTENSIONS).join('|');

const SAFE_PATH_PATTERN =
	/^(?:\.{1,2}\/|\/)?(?:[a-zA-Z0-9_@.-]+\/)*[a-zA-Z0-9_-](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9_-])?\.[a-zA-Z0-9]+(?:(?::\d+(?::\d+)?)|(?:#L\d+(?:-L?\d+)?))?$/;

const BARE_TOKEN_PATTERN = new RegExp(
	`(@[a-zA-Z0-9_-]{1,32})|(#(\\d{1,7}))\\b|((?:\\.{1,2}\\/)?(?:[a-zA-Z0-9_.-]+\\/)*[a-zA-Z0-9_-](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9_-])?\\.(?:${FILE_EXT_GROUP})(?:(?::\\d+(?::\\d+)?)|(?:#L\\d+(?:-L?\\d+)?))?)(?![a-zA-Z0-9_\\/.])`,
	'gi',
);

const INLINE_SYNTAX_PATTERN =
	/(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*([^*\n]+(?:\*(?!\*)[^*\n]*)*)\*\*)|(__([^_\n]+(?:_(?!_)[^_\n]*)*)__)|(\*([^*\n]+)\*)/g;

/**
 * Splits a file reference (possibly with `:line` or `#L10-L20`) into directory, basename, and line suffix.
 */
function splitFileRefParts(raw: string): {
	path: string;
	dir: string;
	base: string;
	suffix: string;
} {
	const trimmed = raw.trim();
	const suffixMatch = /((?::\d+(?::\d+)?)|(?:#L\d+(?:-L?\d+)?))$/i.exec(trimmed);
	const suffix = suffixMatch?.[1] ?? '';
	const withoutSuffix = suffix ? trimmed.slice(0, -suffix.length) : trimmed;
	const slashIdx = Math.max(withoutSuffix.lastIndexOf('/'), withoutSuffix.lastIndexOf('\\'));
	if (slashIdx >= 0) {
		return {
			path: trimmed,
			dir: withoutSuffix.slice(0, slashIdx + 1),
			base: withoutSuffix.slice(slashIdx + 1),
			suffix,
		};
	}
	return {
		path: trimmed,
		dir: '',
		base: withoutSuffix,
		suffix,
	};
}

/**
 * Returns true when a token looks like a source/config/doc file path rather than arbitrary code or a URL.
 */
export function isLikelyFileReference(raw: string): boolean {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > 220) {
		return false;
	}
	if (
		/^(?:https?|mailto|wss?|data|javascript):/i.test(trimmed) ||
		/[\s"'`|&;$<>(){}]/.test(trimmed)
	) {
		return false;
	}
	if (!SAFE_PATH_PATTERN.test(trimmed)) {
		return false;
	}
	const { base } = splitFileRefParts(trimmed);
	const dotIdx = base.lastIndexOf('.');
	if (dotIdx <= 0) {
		return false;
	}
	const ext = base.slice(dotIdx + 1).toLowerCase();
	return KNOWN_FILE_EXTENSIONS.has(ext);
}

function isSafeHref(href: string): boolean {
	const trimmed = href.trim();
	if (!trimmed) {
		return false;
	}
	if (trimmed.startsWith('/') || trimmed.startsWith('#') || trimmed.startsWith('./')) {
		return true;
	}
	return /^(?:https?|mailto):/i.test(trimmed);
}

function parsePlainSegment(text: string): MarkdownInlineNode[] {
	if (!text) {
		return [];
	}
	const nodes: MarkdownInlineNode[] = [];
	let lastIndex = 0;

	for (const match of text.matchAll(BARE_TOKEN_PATTERN)) {
		const index = match.index ?? 0;
		const prevChar = index > 0 ? text[index - 1] : '';

		// Avoid matching emails (dev@example.com) for @mentions.
		if (match[1] && /[a-zA-Z0-9._-]/.test(prevChar)) {
			continue;
		}
		// Avoid matching #seq immediately after identifier chars or inside URLs/colors.
		if (match[2] && /[a-zA-Z0-9_/#&]/.test(prevChar)) {
			continue;
		}
		// Avoid matching file paths inside URLs (https://example.com/a.ts) or after identifier chars.
		if (match[4]) {
			const precedingSlice = text.slice(Math.max(0, index - 16), index);
			if (
				/[a-zA-Z0-9_@/:]/.test(prevChar) ||
				/https?:\/\/[^\s]*$/i.test(precedingSlice) ||
				!isLikelyFileReference(match[4])
			) {
				continue;
			}
		}

		if (index > lastIndex) {
			nodes.push({ kind: 'text', value: text.slice(lastIndex, index) });
		}

		if (match[1]) {
			nodes.push({ kind: 'mention', target: match[1].slice(1), raw: match[1] });
		} else if (match[2] && match[3]) {
			nodes.push({ kind: 'seqRef', seq: Number(match[3]), raw: match[2] });
		} else if (match[4]) {
			const parts = splitFileRefParts(match[4]);
			nodes.push({ kind: 'fileRef', ...parts });
		}

		lastIndex = index + match[0].length;
	}

	if (lastIndex < text.length) {
		nodes.push({ kind: 'text', value: text.slice(lastIndex) });
	}
	return nodes;
}

/**
 * Parses inline Markdown syntax: inline code, Antigravity file pills, links,
 * bold, italic, `@mention`, and `#seq` chips.
 */
export function parseInlineMarkdown(text: string): MarkdownInlineNode[] {
	if (!text) {
		return [];
	}
	const nodes: MarkdownInlineNode[] = [];
	let lastIndex = 0;

	for (const match of text.matchAll(INLINE_SYNTAX_PATTERN)) {
		const index = match.index ?? 0;

		// Prevent single-underscore or single-star inside word boundaries (e.g. a*b*c).
		if (match[9]) {
			const prevChar = index > 0 ? text[index - 1] : '';
			if (/[a-zA-Z0-9]/.test(prevChar)) {
				continue;
			}
		}

		if (index > lastIndex) {
			nodes.push(...parsePlainSegment(text.slice(lastIndex, index)));
		}

		if (match[1]) {
			const codeText = match[1].slice(1, -1);
			if (isLikelyFileReference(codeText)) {
				nodes.push({ kind: 'fileRef', ...splitFileRefParts(codeText) });
			} else {
				nodes.push({ kind: 'code', value: codeText });
			}
		} else if (match[2] && match[3] && match[4]) {
			if (isSafeHref(match[4])) {
				nodes.push({ kind: 'link', label: match[3], href: match[4] });
			} else {
				nodes.push(...parsePlainSegment(match[3]));
			}
		} else if (match[5] && match[6]) {
			nodes.push({ kind: 'strong', children: parseInlineMarkdown(match[6]) });
		} else if (match[7] && match[8]) {
			nodes.push({ kind: 'strong', children: parseInlineMarkdown(match[8]) });
		} else if (match[9] && match[10]) {
			nodes.push({ kind: 'em', children: parseInlineMarkdown(match[10]) });
		}

		lastIndex = index + match[0].length;
	}

	if (lastIndex < text.length) {
		nodes.push(...parsePlainSegment(text.slice(lastIndex)));
	}
	return nodes;
}

const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})([^\n]*)$/;
const HEADING_RE = /^\s{0,3}(#{1,4})\s+(.+?)\s*#*$/;
const HR_RE = /^\s{0,3}(?:(?:-{3,})|(?:\*{3,})|(?:_{3,}))\s*$/;
const BLOCKQUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const UL_ITEM_RE = /^\s{0,3}[-*+]\s+(.+)$/;
const OL_ITEM_RE = /^\s{0,3}\d+[.)]\s+(.+)$/;

function isBlockStarter(line: string): boolean {
	return (
		FENCE_OPEN_RE.test(line) ||
		HEADING_RE.test(line) ||
		HR_RE.test(line) ||
		BLOCKQUOTE_RE.test(line) ||
		UL_ITEM_RE.test(line) ||
		OL_ITEM_RE.test(line)
	);
}

/**
 * Parses Markdown into structured blocks: headings, paragraphs, fenced code blocks,
 * ordered/unordered lists, blockquotes, and horizontal rules.
 */
export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
	if (!markdown) {
		return [];
	}

	const normalized = markdown.replace(/\r\n?/g, '\n');
	const lines = normalized.split('\n');
	const blocks: MarkdownBlock[] = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i] ?? '';

		if (!line.trim()) {
			i += 1;
			continue;
		}

		// Fenced code block (supports unclosed fences during streaming)
		const fenceMatch = FENCE_OPEN_RE.exec(line);
		if (fenceMatch) {
			const fenceMarker = fenceMatch[1] ?? '```';
			const fenceChar = fenceMarker[0] ?? '`';
			const fenceLen = fenceMarker.length;
			const lang = (fenceMatch[2] ?? '').trim().split(/\s+/)[0] ?? '';
			const codeLines: string[] = [];
			i += 1;

			while (i < lines.length) {
				const candidate = lines[i] ?? '';
				const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
				if (closeRe.test(candidate)) {
					i += 1;
					break;
				}
				codeLines.push(candidate);
				i += 1;
			}

			blocks.push({
				kind: 'code',
				lang,
				code: codeLines.join('\n'),
			});
			continue;
		}

		// Heading (#, ##, ###)
		const headingMatch = HEADING_RE.exec(line);
		if (headingMatch) {
			const rawLevel = (headingMatch[1] ?? '#').length;
			const level: 1 | 2 | 3 = rawLevel <= 1 ? 1 : rawLevel === 2 ? 2 : 3;
			blocks.push({
				kind: 'heading',
				level,
				children: parseInlineMarkdown(headingMatch[2] ?? ''),
			});
			i += 1;
			continue;
		}

		// Horizontal rule
		if (HR_RE.test(line)) {
			blocks.push({ kind: 'hr' });
			i += 1;
			continue;
		}

		// Blockquote
		if (BLOCKQUOTE_RE.test(line)) {
			const quoteLines: MarkdownInlineNode[][] = [];
			while (i < lines.length) {
				const qm = BLOCKQUOTE_RE.exec(lines[i] ?? '');
				if (!qm) {
					break;
				}
				const inner = qm[1] ?? '';
				if (inner.trim()) {
					quoteLines.push(parseInlineMarkdown(inner));
				}
				i += 1;
			}
			if (quoteLines.length > 0) {
				blocks.push({ kind: 'blockquote', lines: quoteLines });
			}
			continue;
		}

		// Unordered list
		if (UL_ITEM_RE.test(line)) {
			const items: MarkdownInlineNode[][] = [];
			while (i < lines.length) {
				const ulm = UL_ITEM_RE.exec(lines[i] ?? '');
				if (!ulm) {
					break;
				}
				items.push(parseInlineMarkdown(ulm[1] ?? ''));
				i += 1;
			}
			blocks.push({ kind: 'list', ordered: false, items });
			continue;
		}

		// Ordered list
		if (OL_ITEM_RE.test(line)) {
			const items: MarkdownInlineNode[][] = [];
			while (i < lines.length) {
				const olm = OL_ITEM_RE.exec(lines[i] ?? '');
				if (!olm) {
					break;
				}
				items.push(parseInlineMarkdown(olm[1] ?? ''));
				i += 1;
			}
			blocks.push({ kind: 'list', ordered: true, items });
			continue;
		}

		// Paragraph (collect consecutive text lines until blank line or next block starter)
		const paraLines: MarkdownInlineNode[][] = [];
		while (i < lines.length) {
			const current = lines[i] ?? '';
			if (!current.trim() || (paraLines.length > 0 && isBlockStarter(current))) {
				break;
			}
			paraLines.push(parseInlineMarkdown(current));
			i += 1;
		}
		if (paraLines.length > 0) {
			blocks.push({ kind: 'paragraph', lines: paraLines });
		}
	}

	return blocks;
}

function CodeBlockCard({ lang, code }: { lang: string; code: string }) {
	const [copied, setCopied] = React.useState(false);

	const normalizedLang = lang.trim().toLowerCase();
	const mappedExt = CODE_LANG_TO_EXT[normalizedLang];
	const syntheticFilename = isLikelyFileReference(lang)
		? lang
		: mappedExt
			? `code.${mappedExt}`
			: '';
	const hasVisualFileBadge =
		Boolean(syntheticFilename) && resolveFileTypeMeta(syntheticFilename).kind !== 'generic';
	const displayLabel = lang.trim() || 'code';

	const handleCopy = async () => {
		try {
			await navigator.clipboard?.writeText(code);
			setCopied(true);
			setTimeout(() => setCopied(false), 1500);
		} catch {
			// Ignore clipboard failures in restricted webviews
		}
	};

	return (
		<div className={styles.codeCard}>
			<div className={styles.codeHeader}>
				<span className={styles.codeLangWrap}>
					{hasVisualFileBadge ? <FileTypeIcon filename={syntheticFilename} size={13} /> : null}
					<span className={styles.codeLang}>{displayLabel}</span>
				</span>
				<button
					type="button"
					className={clsx(styles.codeCopyBtn, copied && styles.codeCopyBtnDone)}
					onClick={() => void handleCopy()}
					aria-label={copied ? '已复制代码' : '复制代码'}
				>
					{copied ? <Check size={12} /> : <Copy size={12} />}
					<span>{copied ? '已复制' : '复制'}</span>
				</button>
			</div>
			<pre className={styles.codePre}>
				<code className={styles.codeContent}>{code}</code>
			</pre>
		</div>
	);
}

interface InlineRenderContext {
	onMentionClick?: (target: string) => void;
	onSeqClick?: (seq: number) => void;
	onFileClick?: (path: string) => void;
}

function renderInlineNodes(
	nodes: readonly MarkdownInlineNode[],
	ctx: InlineRenderContext,
	keyPrefix: string,
): React.ReactNode {
	return nodes.map((node, index) => {
		const key = `${keyPrefix}-${index}`;
		switch (node.kind) {
			case 'text':
				return <React.Fragment key={key}>{node.value}</React.Fragment>;

			case 'strong':
				return (
					<strong key={key} className={styles.strong}>
						{renderInlineNodes(node.children, ctx, key)}
					</strong>
				);

			case 'em':
				return (
					<em key={key} className={styles.em}>
						{renderInlineNodes(node.children, ctx, key)}
					</em>
				);

			case 'code':
				return (
					<code key={key} className={styles.inlineCode}>
						{node.value}
					</code>
				);

			case 'fileRef': {
				const inner = (
					<>
						<FileTypeIcon filename={node.path} size={13} className={styles.filePillIcon} />
						<span className={styles.filePillLabel}>
							{node.dir ? <span className={styles.filePillDir}>{node.dir}</span> : null}
							<span className={styles.filePillBase}>{node.base}</span>
							{node.suffix ? <span className={styles.filePillSuffix}>{node.suffix}</span> : null}
						</span>
					</>
				);
				if (ctx.onFileClick) {
					return (
						<button
							key={key}
							type="button"
							className={clsx(styles.filePill, styles.filePillInteractive)}
							title={node.path}
							data-file-ref={node.path}
							onClick={() => ctx.onFileClick?.(node.path)}
						>
							{inner}
						</button>
					);
				}
				return (
					<span key={key} className={styles.filePill} title={node.path} data-file-ref={node.path}>
						{inner}
					</span>
				);
			}

			case 'link':
				return (
					<a
						key={key}
						href={node.href}
						target="_blank"
						rel="noreferrer noopener"
						className={styles.link}
					>
						{node.label}
					</a>
				);

			case 'mention':
				return (
					<button
						key={key}
						type="button"
						className={styles.mentionChip}
						onClick={() => ctx.onMentionClick?.(node.target)}
					>
						{node.raw}
					</button>
				);

			case 'seqRef':
				if (ctx.onSeqClick) {
					return (
						<button
							key={key}
							type="button"
							className={clsx(styles.seqRefChip, styles.seqRefInteractive)}
							onClick={() => ctx.onSeqClick?.(node.seq)}
						>
							{node.raw}
						</button>
					);
				}
				return (
					<span key={key} className={styles.seqRefChip}>
						{node.raw}
					</span>
				);
		}
	});
}

function renderLineList(
	lines: readonly MarkdownInlineNode[][],
	ctx: InlineRenderContext,
	keyPrefix: string,
): React.ReactNode {
	return lines.map((lineNodes, lineIndex) => (
		<React.Fragment key={`${keyPrefix}-l${lineIndex}`}>
			{lineIndex > 0 ? <br /> : null}
			{renderInlineNodes(lineNodes, ctx, `${keyPrefix}-l${lineIndex}`)}
		</React.Fragment>
	));
}

/**
 * Antigravity-grade lightweight Markdown renderer for conversation responses.
 * Renders editorial headings, lists, blockquotes, copyable code cards,
 * clickable `@mention` / `#seq` chips, and colorful `FileTypeIcon` inline file pills.
 */
export function MarkdownRenderer({
	content,
	className,
	onMentionClick,
	onSeqClick,
	onFileClick,
}: MarkdownRendererProps) {
	const blocks = React.useMemo(() => parseMarkdownBlocks(content), [content]);
	const ctx: InlineRenderContext = { onMentionClick, onSeqClick, onFileClick };

	return (
		<div className={clsx(styles.markdownRoot, className)}>
			{blocks.map((block, index) => {
				const key = `blk-${index}`;
				switch (block.kind) {
					case 'heading': {
						if (block.level === 1) {
							return (
								<h1 key={key} className={styles.h1}>
									{renderInlineNodes(block.children, ctx, key)}
								</h1>
							);
						}
						if (block.level === 2) {
							return (
								<h2 key={key} className={styles.h2}>
									{renderInlineNodes(block.children, ctx, key)}
								</h2>
							);
						}
						return (
							<h3 key={key} className={styles.h3}>
								{renderInlineNodes(block.children, ctx, key)}
							</h3>
						);
					}

					case 'paragraph':
						return (
							<p key={key} className={styles.paragraph}>
								{renderLineList(block.lines, ctx, key)}
							</p>
						);

					case 'code':
						return <CodeBlockCard key={key} lang={block.lang} code={block.code} />;

					case 'list': {
						const ListTag = block.ordered ? 'ol' : 'ul';
						return (
							<ListTag key={key} className={block.ordered ? styles.ol : styles.ul}>
								{block.items.map((itemNodes, itemIdx) => (
									<li key={`${key}-i${itemIdx}`} className={styles.listItem}>
										{renderInlineNodes(itemNodes, ctx, `${key}-i${itemIdx}`)}
									</li>
								))}
							</ListTag>
						);
					}

					case 'blockquote':
						return (
							<blockquote key={key} className={styles.blockquote}>
								{renderLineList(block.lines, ctx, key)}
							</blockquote>
						);

					case 'hr':
						return <hr key={key} className={styles.hr} />;
				}
			})}
		</div>
	);
}
