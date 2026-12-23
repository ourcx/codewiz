import React from 'react';
import clsx from 'clsx';
import { Checkbox, Flex, Switch, Text } from '@radix-ui/themes';
import { Check, Copy, KeyRound, Smartphone, Trash2 } from 'lucide-react';
import { Badge, Button, EmptyState, Panel, StatusDot } from '../../components/index.js';
import type { RemoteControlState, RemoteScope } from '../../models/workbench.js';
import styles from './style.module.css';

export interface RemoteControlViewProps {
	remote: RemoteControlState;
	onToggleEnabled?: (enabled: boolean) => void;
	onCreatePairing?: (scopes: RemoteScope[]) => void;
	onRevokeDevice?: (deviceId: string) => void;
	onRevokeAll?: () => void;
	className?: string;
}

const ALL_SCOPES: ReadonlyArray<{ id: RemoteScope; label: string }> = [
	{ id: 'read', label: '查看蜂巢' },
	{ id: 'approve', label: '远程审批' },
	{ id: 'command', label: '发送指令' },
	{ id: 'skydive', label: '远控桌面' },
];

export function RemoteControlView({
	remote,
	onToggleEnabled,
	onCreatePairing,
	onRevokeDevice,
	onRevokeAll,
	className,
}: RemoteControlViewProps) {
	const [selectedScopes, setSelectedScopes] = React.useState<RemoteScope[]>([
		'read',
		'approve',
		'command',
	]);
	const [copied, setCopied] = React.useState(false);
	const [now, setNow] = React.useState(() => Date.now());

	React.useEffect(() => {
		if (!remote.pairing) {
			return undefined;
		}
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [remote.pairing]);

	const toggleScope = (scope: RemoteScope) => {
		setSelectedScopes((current) =>
			current.includes(scope)
				? current.length > 1
					? current.filter((item) => item !== scope)
					: current
				: [...current, scope],
		);
	};

	const copyPairing = async () => {
		if (!remote.pairing) {
			return;
		}
		try {
			await navigator.clipboard?.writeText(`${remote.pairing.url}\n配对码：${remote.pairing.code}`);
			setCopied(true);
			setTimeout(() => setCopied(false), 1800);
		} catch {
			// Ignore clipboard failures in restricted webviews.
		}
	};

	const remainingSec = remote.pairing
		? Math.max(0, Math.ceil((remote.pairing.expiresAt - now) / 1000))
		: 0;

	return (
		<Flex direction="column" gap="4" className={clsx(styles.root, className)}>
			<Panel
				title="远程网关"
				actions={
					onToggleEnabled ? (
						<Flex align="center" gap="2">
							<Text size="1" color="gray">
								{remote.enabled ? '已开启' : '仅本机'}
							</Text>
							<Switch
								size="1"
								checked={remote.enabled}
								onCheckedChange={(checked) => onToggleEnabled(checked)}
							/>
						</Flex>
					) : (
						<StatusDot
							status={remote.enabled ? 'success' : 'stopped'}
							label={remote.enabled ? '已开启' : '仅本机'}
						/>
					)
				}
			>
				<Flex direction="column" gap="3">
					<Text size="1" color="gray" style={{ fontFamily: 'var(--cw-font-mono)' }}>
						{remote.endpointUrl ?? 'http://127.0.0.1:4876'}
					</Text>

					<Flex align="center" justify="between" gap="3" wrap="wrap">
						<Flex align="center" gap="3" wrap="wrap" role="group" aria-label="设备权限作用域">
							{ALL_SCOPES.map((scope) => (
								<Text key={scope.id} as="label" size="1">
									<Flex align="center" gap="2" style={{ cursor: 'pointer' }}>
										<Checkbox
											size="1"
											checked={selectedScopes.includes(scope.id)}
											onCheckedChange={() => toggleScope(scope.id)}
										/>
										<span>{scope.label}</span>
									</Flex>
								</Text>
							))}
						</Flex>

						{onCreatePairing ? (
							<Button
								size="sm"
								variant="primary"
								iconLeft={<KeyRound size={12} />}
								onClick={() => onCreatePairing(selectedScopes)}
							>
								生成配对码
							</Button>
						) : null}
					</Flex>

					{remote.pairing ? (
						<div className={styles.pairCard}>
							<div className={styles.qrPlaceholder} aria-label="配对二维码占位">
								<svg
									viewBox="0 0 36 36"
									width="76"
									height="76"
									fill="currentColor"
									aria-hidden="true"
								>
									<rect x="2" y="2" width="10" height="10" rx="1" />
									<rect x="24" y="2" width="10" height="10" rx="1" />
									<rect x="2" y="24" width="10" height="10" rx="1" />
									<rect x="15" y="6" width="4" height="4" />
									<rect x="15" y="15" width="6" height="6" />
									<rect x="24" y="16" width="4" height="4" />
									<rect x="15" y="25" width="4" height="5" />
									<rect x="24" y="24" width="10" height="4" />
									<rect x="28" y="30" width="6" height="4" />
								</svg>
							</div>
							<Flex direction="column" gap="1" minWidth="0" style={{ flex: 1 }}>
								<Text size="1" color="gray">
									{remainingSec > 0 ? `${remainingSec}s 后失效` : '已过期'}
								</Text>
								<div className={styles.pairCode}>{remote.pairing.code}</div>
								<Text size="1" color="gray" truncate style={{ fontFamily: 'var(--cw-font-mono)' }}>
									{remote.pairing.url}
								</Text>
								<Flex align="center" gap="2" mt="1" wrap="wrap">
									{remote.pairing.scopes.map((s) => (
										<Badge key={s} tone="accent" size="sm">
											{s}
										</Badge>
									))}
									<Button
										size="sm"
										variant="secondary"
										iconLeft={copied ? <Check size={12} /> : <Copy size={12} />}
										onClick={() => void copyPairing()}
									>
										{copied ? '已复制' : '复制'}
									</Button>
								</Flex>
							</Flex>
						</div>
					) : null}
				</Flex>
			</Panel>

			<Panel
				title={`已配对设备 (${remote.devices.length})`}
				actions={
					onRevokeAll && remote.devices.length > 0 ? (
						<Button size="sm" variant="danger" onClick={onRevokeAll}>
							全部吊销
						</Button>
					) : undefined
				}
			>
				{remote.devices.length === 0 ? (
					<EmptyState
						icon={<Smartphone size={18} strokeWidth={1.7} />}
						title="暂无已配对设备"
						description="生成一次性配对码后，可在手机浏览器打开链接远程控制蜂巢与桌面。"
					/>
				) : (
					<Flex direction="column" gap="2">
						{remote.devices.map((device) => (
							<div key={device.deviceId} className={styles.deviceRow}>
								<Flex direction="column" gap="1" minWidth="0" style={{ flex: 1 }}>
									<Flex align="center" gap="2">
										<StatusDot status={device.connected ? 'success' : 'stopped'} />
										<Text size="2" weight="medium">
											{device.label}
										</Text>
									</Flex>
									<Flex align="center" gap="1" wrap="wrap">
										{device.scopes.map((scope) => (
											<Badge key={scope} tone="info" size="sm">
												{scope}
											</Badge>
										))}
										<Text size="1" color="gray">
											· {new Date(device.lastSeenAt).toLocaleString('zh-CN')}
										</Text>
									</Flex>
								</Flex>
								{onRevokeDevice ? (
									<Button
										size="sm"
										variant="danger"
										iconLeft={<Trash2 size={12} />}
										onClick={() => onRevokeDevice(device.deviceId)}
									>
										吊销
									</Button>
								) : null}
							</div>
						))}
					</Flex>
				)}
			</Panel>
		</Flex>
	);
}
