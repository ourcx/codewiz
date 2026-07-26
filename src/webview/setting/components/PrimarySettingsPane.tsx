import { type CodeWizSettings } from '../../../integrations/llm';

type CodeWizSettingsPaneProps = {
	settings: CodeWizSettings;
	onChange: (settings: CodeWizSettings) => void;
};

export function CodeWizSettingsPane({ settings, onChange }: CodeWizSettingsPaneProps) {
	return (
		<div>
			<h2>CodeWiz 设置</h2>
		</div>
	);
}
