import React from 'react';
import { createRoot } from 'react-dom/client';
import '../tokens/index.css';
import { CodeWizApp } from '../app/CodeWizApp.js';
import { WsBridge } from '../bridge/ws-bridge.js';
import { Button, Panel, TextInput } from '../components/index.js';
import { ThemeProvider } from '../tokens/theme-provider.js';

const TOKEN_STORAGE_KEY = 'codewiz.remote.token.v1';

function readInitialToken(): { token: string; pairCode: string } {
	const params = new URLSearchParams(window.location.search);
	const queryToken = params.get('token')?.trim() ?? '';
	const pairCode = params.get('pair')?.trim() ?? '';
	if (queryToken) {
		try {
			window.localStorage.setItem(TOKEN_STORAGE_KEY, queryToken);
		} catch {
			// Ignore storage failures
		}
		// Strip sensitive query params from address bar
		params.delete('token');
		const nextSearch = params.toString();
		window.history.replaceState(
			null,
			'',
			`${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`,
		);
		return { token: queryToken, pairCode };
	}
	let stored = '';
	try {
		stored = window.localStorage.getItem(TOKEN_STORAGE_KEY) ?? '';
	} catch {
		stored = '';
	}
	return { token: stored, pairCode };
}

function PwaBootstrap() {
	const initial = React.useMemo(() => readInitialToken(), []);
	const [token, setToken] = React.useState(initial.token);
	const [pairCode, setPairCode] = React.useState(initial.pairCode);
	const [deviceName, setDeviceName] = React.useState(() =>
		/iPhone|iPad|Android/i.test(navigator.userAgent) ? 'Mobile Browser' : 'Web Workbench',
	);
	const [manualToken, setManualToken] = React.useState('');
	const [error, setError] = React.useState<string | null>(null);
	const [busy, setBusy] = React.useState(false);

	const bridge = React.useMemo(
		() => (token ? new WsBridge({ httpUrl: window.location.origin, token }) : undefined),
		[token],
	);

	const exchangePairing = async (event: React.FormEvent) => {
		event.preventDefault();
		if (!pairCode.trim()) {
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const res = await fetch(`${window.location.origin}/v1/remote/exchange`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					code: pairCode.trim(),
					deviceName: deviceName.trim() || 'Web Client',
					platform: navigator.platform || 'web',
				}),
			});
			const data = (await res.json()) as { token?: string; error?: string };
			if (!res.ok || !data.token) {
				throw new Error(data.error ?? `配对失败 (${res.status})`);
			}
			window.localStorage.setItem(TOKEN_STORAGE_KEY, data.token);
			setToken(data.token);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const saveManualToken = (event: React.FormEvent) => {
		event.preventDefault();
		const cleaned = manualToken.trim();
		if (!cleaned) {
			return;
		}
		try {
			window.localStorage.setItem(TOKEN_STORAGE_KEY, cleaned);
		} catch {
			// Ignore
		}
		setToken(cleaned);
	};

	if (bridge) {
		return <CodeWizApp bridge={bridge} layoutMode="auto" />;
	}

	return (
		<ThemeProvider>
			<div
				style={{
					minHeight: '100vh',
					display: 'flex',
					alignItems: 'center',
					justifyContent: 'center',
					padding: 'var(--cw-space-5)',
					background: 'var(--cw-bg-canvas)',
					color: 'var(--cw-fg-primary)',
				}}
			>
				<div
					style={{ width: '100%', maxWidth: '420px', display: 'grid', gap: 'var(--cw-space-4)' }}
				>
					<Panel
						title="连接 CodeWiz 蜂巢守护进程"
						subtitle="输入桌面端生成的 6 位一次性配对码，或使用本地 Master Token 登录。"
					>
						<form
							onSubmit={(e) => void exchangePairing(e)}
							style={{ display: 'grid', gap: 'var(--cw-space-3)' }}
						>
							<TextInput
								label="6 位配对码"
								value={pairCode}
								onChange={setPairCode}
								placeholder="例如：482910"
							/>
							<TextInput
								label="设备名称"
								value={deviceName}
								onChange={setDeviceName}
								placeholder="Mobile Browser"
							/>
							{error ? (
								<div style={{ color: 'var(--cw-danger)', fontSize: 'var(--cw-text-xs)' }}>
									{error}
								</div>
							) : null}
							<Button type="submit" variant="primary" loading={busy} fullWidth>
								配对并进入工作台
							</Button>
						</form>
					</Panel>
					<Panel title="本地主控令牌（可选）">
						<form onSubmit={saveManualToken} style={{ display: 'grid', gap: 'var(--cw-space-3)' }}>
							<TextInput
								label="Bearer Token"
								type="password"
								value={manualToken}
								onChange={setManualToken}
								placeholder="粘贴 CODEWIZ_DAEMON_TOKEN"
							/>
							<Button type="submit" variant="secondary" fullWidth>
								使用 Token 连接
							</Button>
						</form>
					</Panel>
				</div>
			</div>
		</ThemeProvider>
	);
}

const root = document.getElementById('root');
if (!root) {
	throw new Error('Missing #root container');
}
createRoot(root).render(
	<React.StrictMode>
		<PwaBootstrap />
	</React.StrictMode>,
);
