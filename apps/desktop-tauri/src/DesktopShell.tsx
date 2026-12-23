import React from 'react';
import {
	Button as RadixButton,
	Flex,
	IconButton,
	Popover,
	Separator,
	Text,
	Tooltip,
} from '@radix-ui/themes';
import { OctagonX, RefreshCw, ShieldAlert, X } from 'lucide-react';
import {
	AppShell,
	CodeWizLogoIcon,
	StatusDot,
	ThemeSwitcher,
	invokeTauriCommand,
	isTauriHost,
	selectWorkbenchState,
	useBridge,
	useBridgeState,
	useConnectionStatus,
	useTheme,
	type ConnectionStatus,
	type DaemonConnectionInfo,
	type OsPermissionStatus,
	type StatusDotState,
} from '@codewiz/ui';
import styles from './DesktopShell.module.css';

interface DesktopDaemonInfo extends DaemonConnectionInfo {
	status?: string;
	pid?: number;
	restartCount?: number;
	lastError?: string | null;
}

interface EmergencyStopResult {
	ok: boolean;
	statusCode?: number;
	message: string;
}

function mapConnectionToDot(status: ConnectionStatus): StatusDotState {
	switch (status) {
		case 'connected':
			return 'running';
		case 'connecting':
		case 'reconnecting':
			return 'working';
		case 'error':
			return 'error';
		default:
			return 'stopped';
	}
}

function mapConnectionLabel(status: ConnectionStatus): string {
	switch (status) {
		case 'connected':
			return '在线';
		case 'connecting':
			return '连接中';
		case 'reconnecting':
			return '重连中';
		case 'error':
			return '异常';
		default:
			return '离线';
	}
}

function isMacNavigator(): boolean {
	if (typeof navigator === 'undefined') {
		return false;
	}
	return /mac/i.test(navigator.platform || navigator.userAgent);
}

export function DesktopShell() {
	const bridge = useBridge();
	const rawState = useBridgeState();
	const view = React.useMemo(() => selectWorkbenchState(rawState), [rawState]);
	const { status: connectionStatus, error: connectionError } = useConnectionStatus();
	const { mode: themeMode, setMode: setThemeMode } = useTheme();
	const inTauri = isTauriHost();
	const isMac = isMacNavigator();

	const [daemonInfo, setDaemonInfo] = React.useState<DesktopDaemonInfo | null>(null);
	const [permissions, setPermissions] = React.useState<OsPermissionStatus>({
		screenRecording: 'unknown',
		accessibility: 'unknown',
	});
	const [busyAction, setBusyAction] = React.useState<'restart' | 'stop' | 'perm' | null>(null);
	const [notice, setNotice] = React.useState<{ text: string; isError?: boolean } | null>(null);

	const refreshHostState = React.useCallback(async () => {
		if (!inTauri) {
			return;
		}
		try {
			const [info, perms] = await Promise.all([
				invokeTauriCommand<DesktopDaemonInfo>('get_daemon_info'),
				invokeTauriCommand<OsPermissionStatus>('check_permissions'),
			]);
			setDaemonInfo(info);
			setPermissions(perms);
		} catch (err) {
			setNotice({
				text: err instanceof Error ? err.message : String(err),
				isError: true,
			});
		}
	}, [inTauri]);

	React.useEffect(() => {
		void refreshHostState();
	}, [refreshHostState]);

	React.useEffect(() => {
		if (!notice || notice.isError) {
			return undefined;
		}
		const timer = setTimeout(() => setNotice(null), 3200);
		return () => clearTimeout(timer);
	}, [notice]);

	const handleRestartDaemon = async () => {
		setBusyAction('restart');
		setNotice(null);
		try {
			if (inTauri) {
				const info = await invokeTauriCommand<DesktopDaemonInfo>('restart_daemon');
				setDaemonInfo(info);
			}
			await bridge.connect();
			setNotice({ text: '本地守护进程已重启' });
		} catch (err) {
			setNotice({
				text: `重启失败：${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			});
		} finally {
			setBusyAction(null);
		}
	};

	const handleRefreshPermissions = async () => {
		if (!inTauri) {
			return;
		}
		setBusyAction('perm');
		try {
			const perms = await invokeTauriCommand<OsPermissionStatus>('check_permissions');
			setPermissions(perms);
			if (perms.screenRecording === 'granted' && perms.accessibility === 'granted') {
				setNotice({ text: '系统权限已全部授予' });
			}
		} catch (err) {
			setNotice({
				text: `权限检测失败：${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			});
		} finally {
			setBusyAction(null);
		}
	};

	const handleOpenPermissionPane = async (pane: 'screen-recording' | 'accessibility') => {
		if (!inTauri) {
			return;
		}
		try {
			await invokeTauriCommand('open_permission_pane', { permission: pane });
		} catch (err) {
			setNotice({
				text: `无法打开系统设置：${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			});
		}
	};

	const handleEmergencyStop = async () => {
		setBusyAction('stop');
		try {
			if (inTauri) {
				const res = await invokeTauriCommand<EmergencyStopResult>('trigger_emergency_stop');
				setNotice({ text: res.message, isError: !res.ok });
			} else {
				const res = await bridge.dispatch({ type: 'skydive/emergency-stop' });
				setNotice({
					text: res.ok ? '已紧急停止桌面操控' : (res.error ?? '急停失败'),
					isError: !res.ok,
				});
			}
		} catch (err) {
			setNotice({
				text: `急停失败：${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			});
		} finally {
			setBusyAction(null);
		}
	};

	const needsPermissionAction =
		inTauri && (permissions.screenRecording === 'denied' || permissions.accessibility === 'denied');
	const skydiveActive = view.skydive.active;

	const hostActions = (
		<Flex align="center" gap="2" className={styles.noDrag}>
			{skydiveActive ? (
				<RadixButton
					size="1"
					variant="solid"
					color="red"
					loading={busyAction === 'stop'}
					onClick={() => void handleEmergencyStop()}
					style={{ cursor: 'pointer' }}
				>
					<OctagonX size={12} />
					急停控屏
				</RadixButton>
			) : null}

			{needsPermissionAction ? (
				<Popover.Root>
					<Popover.Trigger>
						<Tooltip content="macOS 控屏权限待授予">
							<IconButton
								size="1"
								variant="soft"
								color="amber"
								aria-label="待授权限"
								style={{ cursor: 'pointer' }}
							>
								<ShieldAlert size={13} />
							</IconButton>
						</Tooltip>
					</Popover.Trigger>
					<Popover.Content size="2" style={{ width: 276 }}>
						<Flex direction="column" gap="3">
							<Text size="1" color="gray" style={{ lineHeight: 1.55 }}>
								桌面感知与实时控屏需要授予 macOS 系统权限，授权后重新检测即可生效。
							</Text>
							<Flex direction="column" gap="2">
								{permissions.screenRecording === 'denied' ? (
									<RadixButton
										size="1"
										variant="soft"
										color="gray"
										onClick={() => void handleOpenPermissionPane('screen-recording')}
										style={{ cursor: 'pointer', justifyContent: 'flex-start' }}
									>
										打开「屏幕录制」设置
									</RadixButton>
								) : null}
								{permissions.accessibility === 'denied' ? (
									<RadixButton
										size="1"
										variant="soft"
										color="gray"
										onClick={() => void handleOpenPermissionPane('accessibility')}
										style={{ cursor: 'pointer', justifyContent: 'flex-start' }}
									>
										打开「辅助功能」设置
									</RadixButton>
								) : null}
							</Flex>
							<Separator size="4" />
							<RadixButton
								size="1"
								variant="ghost"
								color="gray"
								loading={busyAction === 'perm'}
								onClick={() => void handleRefreshPermissions()}
								style={{ cursor: 'pointer', alignSelf: 'flex-end' }}
							>
								<RefreshCw size={12} />
								重新检测
							</RadixButton>
						</Flex>
					</Popover.Content>
				</Popover.Root>
			) : null}

			<Popover.Root>
				<Popover.Trigger>
					<button type="button" className={styles.statusTrigger} title="本地 Daemon 状态">
						<StatusDot status={mapConnectionToDot(connectionStatus)} />
						<span>{mapConnectionLabel(connectionStatus)}</span>
					</button>
				</Popover.Trigger>
				<Popover.Content size="1" style={{ width: 244 }}>
					<Flex direction="column" gap="2">
						<Flex align="center" justify="between" gap="2">
							<Flex align="center" gap="2">
								<CodeWizLogoIcon size={15} />
								<Text size="1" weight="medium">
									CodeWiz Daemon
								</Text>
							</Flex>
							<StatusDot
								status={mapConnectionToDot(connectionStatus)}
								label={mapConnectionLabel(connectionStatus)}
							/>
						</Flex>
						<Text size="1" color="gray" style={{ fontFamily: 'var(--cw-font-mono)' }}>
							127.0.0.1:{daemonInfo?.port ?? 4876}
							{daemonInfo?.pid ? ` · PID ${daemonInfo.pid}` : ''}
						</Text>
						{connectionError || daemonInfo?.lastError ? (
							<Text size="1" color="red">
								{connectionError ?? daemonInfo?.lastError}
							</Text>
						) : null}
						<Separator size="4" />
						<RadixButton
							size="1"
							variant="soft"
							color="gray"
							loading={busyAction === 'restart'}
							onClick={() => void handleRestartDaemon()}
							style={{ cursor: 'pointer' }}
						>
							<RefreshCw size={12} />
							重启守护进程
						</RadixButton>
					</Flex>
				</Popover.Content>
			</Popover.Root>

			<ThemeSwitcher value={themeMode} onChange={setThemeMode} compact />
		</Flex>
	);

	return (
		<div className={styles.root}>
			{notice ? (
				<div className={`${styles.toast} ${notice.isError ? styles.toastError : ''}`} role="status">
					<Text size="1">{notice.text}</Text>
					<Tooltip content="关闭">
						<IconButton
							size="1"
							variant="ghost"
							color="gray"
							onClick={() => setNotice(null)}
							style={{ cursor: 'pointer' }}
						>
							<X size={12} />
						</IconButton>
					</Tooltip>
				</div>
			) : null}

			<AppShell
				layoutMode="desktop"
				chromeMode="embedded"
				macInset={isMac && inTauri}
				topBarActions={hostActions}
				className={styles.appShell}
			/>
		</div>
	);
}
