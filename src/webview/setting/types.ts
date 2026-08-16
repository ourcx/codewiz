import type { LLMConfigurationViewModel, LLMSettings } from '../../integrations/llm';

export type SettingsPageProps = {
	viewModel: LLMConfigurationViewModel;
	onSave: (settings: LLMSettings) => void;
};

export type SettingsTab =
	'api' | 'codewiz' | 'select' | 'subagent' | 'terminal' | 'tools' | 'about';

export type SettingsSwitchShellProps = {
	activeTab: SettingsTab;
	onTabChange: (tab: SettingsTab) => void;
	children: React.ReactNode;
};

export const CUSTOM_MODEL_OPTION_VALUE = '__custom_model__';

export type ApiSettingsPaneProps = {
	viewModel: SettingsPageProps['viewModel'];
	settings: LLMSettings;
	// 沿用局部 patch 的写法，父级只管合并。
	onChange: (patch: Partial<LLMSettings>) => void;
};
