import React from 'react';
import {
	agentModelOptions,
	DEFAULT_AGENT_ROUTING,
	TASK_BACKEND_LABEL,
	type ChatAssistant,
} from '../../shared/agent-routing.js';
import { SelectField } from '../components/SelectField';
import type { LLMSettings } from '../../integrations/llm';
import { Button } from '../components/Button';
import styles from './style.module.css';
import { TabButton } from './components/TabButton';
import { TerminalSettingsPane } from './components/TerminalSettingsPane';
import type { SettingsPageProps, SettingsTab } from './types';
import { ApiSettingsPane } from './components/ApiSettingsPane';
import { CodeWizSettingsPane } from './components/PrimarySettingsPane';
import { SubAgentSettingsPane } from './components/SubAgentSettingsPane';

const settingsTabs = [
	{ id: 'select', label: '参与者与模型' },
	{ id: 'api', label: '接口' },
	{ id: 'terminal', label: '终端' },
	{ id: 'subagent', label: '子代理' },
	{ id: 'codewiz', label: '通用' },
] as const satisfies ReadonlyArray<{ id: SettingsTab; label: string }>;

// 设置页只负责编辑配置和触发保存，不直接依赖 VS Code API。
// 真正的持久化由扩展侧处理，这样页面层保持纯 UI。
export function SettingsPage({ viewModel, agentModels, onSave }: SettingsPageProps) {
	const [settings, setSettings] = React.useState<LLMSettings>(viewModel.settings);
	const [activeTab, setActiveTab] = React.useState<(typeof settingsTabs)[number]>(settingsTabs[0]);

	const updateSettings = (patch: Partial<LLMSettings>) => {
		setSettings((current) => ({ ...current, ...patch }));
	};

	const defaults = settings.agentDefaults ?? DEFAULT_AGENT_ROUTING;
	const agents = Object.entries(TASK_BACKEND_LABEL).map(([value, label]) => ({ value, label }));
	const assistantOptions =
		settings.providerId !== 'google'
			? [
					...agents,
					{
						value: 'configured',
						label:
							viewModel.providers.find(({ id }) => id === settings.providerId)?.label ??
							'已配置接口',
					},
				]
			: agents;

	return (
		<section className={styles.settingsPage} aria-labelledby="settings-page-title">
			<nav className={styles.settingsTabs} aria-label="设置分类">
				{settingsTabs.map((tab) => (
					<TabButton
						key={tab.id}
						active={activeTab === tab}
						label={tab.label}
						icon={tab.id}
						onClick={() => setActiveTab(tab)}
					/>
				))}
			</nav>
			<header className={styles.settingsHeader}>
				<div>
					<h1 id="settings-page-title" className={styles.settingsTitle}>
						设置
					</h1>
					<p id="settings-category" className={styles.settingsCategory}>
						{activeTab.label}
					</p>
				</div>
				<Button className={styles.primaryButton} onClick={() => onSave(settings)}>
					完成
				</Button>
			</header>
			<div
				key={activeTab.id}
				className={styles.settingsContent}
				role="region"
				aria-labelledby="settings-category"
				tabIndex={0}
			>
				{activeTab.id === 'select' && (
					<>
						<section className={styles.settingsCard} aria-labelledby="default-routing-title">
							<h2 id="default-routing-title" className={styles.settingsSectionTitle}>
								对话默认项
							</h2>
							<SelectField
								label="默认模型来源"
								value={defaults.assistant}
								options={assistantOptions}
								onChange={(value) =>
									updateSettings({
										agentDefaults: { ...defaults, assistant: value as ChatAssistant },
									})
								}
							/>
						</section>
						<section className={styles.settingsCard} aria-labelledby="default-models-title">
							<h2 id="default-models-title" className={styles.settingsSectionTitle}>
								默认模型
							</h2>
							{assistantOptions.map(({ value, label }) => {
								const agent = value as ChatAssistant;
								const model = defaults.models[agent] ?? '';
								return (
									<SelectField
										key={agent}
										label={label}
										value={model}
										options={agentModelOptions(agentModels, agent, model)}
										onChange={(next) =>
											updateSettings({
												agentDefaults: {
													...defaults,
													models: { ...defaults.models, [agent]: next },
												},
											})
										}
									/>
								);
							})}
							<p className={styles.helpText}>
								单次对话可临时切换模型。Codex 和 TraeX 使用本机 CLI 登录，Gemini
								的密钥在「接口」里配置。
							</p>
						</section>
					</>
				)}

				{activeTab.id === 'api' && (
					<ApiSettingsPane viewModel={viewModel} settings={settings} onChange={updateSettings} />
				)}
				{activeTab.id === 'terminal' && (
					<TerminalSettingsPane
						settings={settings.terminalSettings}
						onChange={(terminalSettings) => {
							updateSettings({ terminalSettings });
						}}
					/>
				)}
				{activeTab.id === 'subagent' && (
					<SubAgentSettingsPane
						codewizSettings={settings.codewizSettings}
						onCodeWizChange={(codewizSettings) => {
							updateSettings({ codewizSettings });
						}}
					/>
				)}
				{activeTab.id === 'codewiz' && (
					<CodeWizSettingsPane
						settings={settings.codewizSettings}
						onChange={(codewizSettings) => {
							updateSettings({ codewizSettings });
						}}
					/>
				)}
			</div>
		</section>
	);
}
