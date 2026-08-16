import React from 'react';
import type { LLMSettings } from '../../integrations/llm';
import { Button } from '../components/Button';
import styles from './style.module.css';
import { TabButton } from './components/TabButton';
import { TerminalSettingsPane } from './components/TerminalSettingsPane';
import type { SettingsPageProps, SettingsSwitchShellProps, SettingsTab } from './types';
import { ApiSettingsPane } from './components/ApiSettingsPane';
import { CodeWizSettingsPane } from './components/PrimarySettingsPane';
import { SubAgentSettingsPane } from './components/SubAgentSettingsPane';

function SettingsSwitchShell({ activeTab, onTabChange, children }: SettingsSwitchShellProps) {
	return (
		<div className={styles.settingsShell}>
			<nav className={styles.settingsTabs} aria-label="设置分类">
				<TabButton
					active={activeTab === 'api'}
					label="API 配置"
					icon="api"
					onClick={() => {
						onTabChange('api');
					}}
				/>
				<TabButton
					active={activeTab === 'terminal'}
					label="终端设置"
					icon="terminal"
					onClick={() => {
						onTabChange('terminal');
					}}
				/>
				<TabButton
					active={activeTab === 'subagent'}
					label="子代理设置"
					icon="subagent"
					onClick={() => {
						onTabChange('subagent');
					}}
				/>
				<TabButton
					active={activeTab === 'codewiz'}
					label="codewiz 配置"
					icon="codewiz"
					onClick={() => {
						onTabChange('codewiz');
					}}
				/>
			</nav>
			<div className={styles.settingsContent}>{children}</div>
		</div>
	);
}

// 设置页只负责编辑配置和触发保存，不直接依赖 VS Code API。
// 真正的持久化由扩展侧处理，这样页面层保持纯 UI。
export function SettingsPage({ viewModel, onSave }: SettingsPageProps) {
	const [settings, setSettings] = React.useState<LLMSettings>(viewModel.settings);
	const [activeTab, setActiveTab] = React.useState<SettingsTab>('api');

	React.useEffect(() => {
		// 扩展侧下发新配置后，页面表单需要同步刷新。
		setSettings(viewModel.settings);
	}, [viewModel]);

	const updateSettings = (patch: Partial<LLMSettings>) => {
		setSettings((current) => ({ ...current, ...patch }));
	};

	return (
		<section className={styles.settingsPage} aria-labelledby="settings-page-title">
			<SettingsSwitchShell activeTab={activeTab} onTabChange={setActiveTab}>
				<div className={styles.settingsMain}>
					<div className={styles.settingsHeader}>
						<div>
							<h1 id="settings-page-title" className={styles.settingsTitle}>
								设置
							</h1>
						</div>
						<div className={styles.settingsHeaderActions}>
							<Button
								className={styles.primaryButton}
								onClick={() => {
									onSave(settings);
								}}
							>
								完成
							</Button>
						</div>
					</div>

					{activeTab === 'api' && (
						<ApiSettingsPane viewModel={viewModel} settings={settings} onChange={updateSettings} />
					)}
					{activeTab === 'terminal' && (
						<TerminalSettingsPane
							settings={settings.terminalSettings}
							onChange={(terminalSettings) => {
								updateSettings({ terminalSettings });
							}}
						/>
					)}
					{activeTab === 'subagent' && (
						<SubAgentSettingsPane
							codewizSettings={settings.codewizSettings}
							onCodeWizChange={(codewizSettings) => {
								updateSettings({ codewizSettings });
							}}
						/>
					)}
					{activeTab === 'codewiz' && (
						<CodeWizSettingsPane
							settings={settings.codewizSettings}
							onChange={(codewizSettings) => {
								updateSettings({ codewizSettings });
							}}
						/>
					)}
				</div>
			</SettingsSwitchShell>
		</section>
	);
}
