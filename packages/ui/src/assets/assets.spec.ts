import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
	AGENT_AVATAR_DATA_URIS,
	AgentAvatar,
	CodeWizLogoIcon,
	CodexBrandIcon,
	EngineBrandIcon,
	FileTypeIcon,
	GeminiSparkIcon,
	PiBrandIcon,
	SwarmHexIcon,
	TraeBrandIcon,
	resolveAgentAvatarPreset,
	resolveFileTypeMeta,
} from './index.js';

describe('@codewiz/ui assets', () => {
	it('bundles all 4 compressed 160px pixel-art avatars as lightweight JPEG data URIs', () => {
		for (const key of ['coordinator', 'coder', 'verifier', 'browser'] as const) {
			const uri = AGENT_AVATAR_DATA_URIS[key];
			expect(uri.startsWith('data:image/jpeg;base64,')).toBe(true);
			const rawBytes = Buffer.from(uri.slice('data:image/jpeg;base64,'.length), 'base64').length;
			expect(rawBytes).toBeGreaterThan(1000);
			expect(rawBytes).toBeLessThan(12 * 1024);
		}
	});

	it('maps Swarm roles and roster names to deterministic avatar presets', () => {
		expect(resolveAgentAvatarPreset({ role: 'coordinator' })).toBe('coordinator');
		expect(resolveAgentAvatarPreset({ name: 'coordinator' })).toBe('coordinator');
		expect(resolveAgentAvatarPreset({ role: 'verifier' })).toBe('verifier');
		expect(resolveAgentAvatarPreset({ name: 'code-reviewer' })).toBe('verifier');
		expect(resolveAgentAvatarPreset({ role: 'monitor', name: 'monitor' })).toBe('verifier');
		expect(resolveAgentAvatarPreset({ name: 'qa-runner' })).toBe('verifier');
		expect(resolveAgentAvatarPreset({ name: 'browser-qa' })).toBe('browser');
		expect(resolveAgentAvatarPreset({ name: 'browser-explorer' })).toBe('browser');
		expect(resolveAgentAvatarPreset({ name: 'live-skydive' })).toBe('browser');
		expect(resolveAgentAvatarPreset({ name: 'ui-polisher' })).toBe('browser');
		expect(resolveAgentAvatarPreset({ name: 'arch-core', role: 'worker' })).toBe('coder');
		expect(resolveAgentAvatarPreset({ name: 'arch-core', preset: 'browser' })).toBe('browser');
	});

	it('resolves FileTypeIcon metadata for common code and doc files', () => {
		expect(resolveFileTypeMeta('packages/ui/src/assets/brand-icons.tsx')).toMatchObject({
			id: 'tsx',
			label: 'TS',
		});
		expect(resolveFileTypeMeta('index.ts')).toMatchObject({ id: 'ts', label: 'TS' });
		expect(resolveFileTypeMeta('commands.rs')).toMatchObject({ id: 'rs', label: 'RS' });
		expect(resolveFileTypeMeta('theme-dark.css')).toMatchObject({ id: 'css', label: 'CSS' });
		expect(resolveFileTypeMeta('package.json')).toMatchObject({ id: 'json', label: '{}' });
		expect(resolveFileTypeMeta('README.MD')).toMatchObject({ id: 'md', label: 'MD' });
		expect(resolveFileTypeMeta('notes.unknown')).toMatchObject({ id: 'generic', kind: 'generic' });
	});

	it('renders all multi-color SVG brand icons and AgentAvatar variants cleanly to markup', () => {
		const html = renderToStaticMarkup(
			React.createElement(
				'div',
				null,
				React.createElement(CodeWizLogoIcon, { size: 20 }),
				React.createElement(GeminiSparkIcon, { size: 16 }),
				React.createElement(CodexBrandIcon, { size: 16, variant: 'emerald' }),
				React.createElement(CodexBrandIcon, { size: 16, variant: 'monochrome' }),
				React.createElement(PiBrandIcon, { size: 16 }),
				React.createElement(TraeBrandIcon, { size: 16 }),
				React.createElement(SwarmHexIcon, { size: 16 }),
				React.createElement(EngineBrandIcon, { backend: 'pi', size: 16 }),
				React.createElement(EngineBrandIcon, { backend: 'codex', size: 16 }),
				React.createElement(EngineBrandIcon, { backend: 'gemini', size: 16 }),
				React.createElement(EngineBrandIcon, { backend: 'traex', size: 16 }),
				React.createElement(FileTypeIcon, { filename: 'AppShell.tsx', size: 15 }),
				React.createElement(FileTypeIcon, { filename: 'lib.rs', size: 15 }),
				React.createElement(FileTypeIcon, { filename: 'style.css', size: 15 }),
				React.createElement(FileTypeIcon, { filename: 'package.json', size: 15 }),
				React.createElement(FileTypeIcon, { filename: 'README.md', size: 15 }),
				React.createElement(FileTypeIcon, { filename: 'Makefile', size: 15 }),
				React.createElement(AgentAvatar, {
					name: 'coordinator',
					role: 'coordinator',
					backend: 'gemini',
					showBackendBadge: true,
				}),
				React.createElement(AgentAvatar, {
					name: 'arch-core',
					role: 'worker',
					state: 'working',
				}),
				React.createElement(AgentAvatar, { name: 'user', role: 'user' }),
				React.createElement(AgentAvatar, { name: 'system', role: 'system' }),
			),
		);

		expect(html).toContain('<svg');
		expect(html).toContain('data:image/jpeg;base64,');
		expect(html).toContain('data-avatar-preset="coordinator"');
		expect(html).toContain('data-avatar-preset="coder"');
		expect(html).toContain('data-avatar-preset="user"');
		expect(html).toContain('data-avatar-preset="system"');
		expect(html).toContain('currentColor');
		expect(html).toContain('>TS<');
		expect(html).toContain('>RS<');
		expect(html).toContain('>CSS<');
		expect(html).toContain('>{}<');
		expect(html).toContain('>MD<');
	});
});
