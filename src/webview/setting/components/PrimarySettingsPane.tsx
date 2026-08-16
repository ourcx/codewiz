import { type CodeWizSettings } from '../../../integrations/llm';
import { SelectField } from '../../components/SelectField';
import { FormField } from '../../home/components/FormField';
import styles from '../style.module.css';
import { SidebarIcon } from './TabButton';

type CodeWizSettingsPaneProps = {
	settings: CodeWizSettings;
	onChange: (settings: CodeWizSettings) => void;
};

const TELEMETRY_OPTIONS = [
	{ value: 'off', label: '关闭' },
	{ value: 'metrics', label: '指标' },
	{ value: 'verbose', label: '详细' },
];

export function CodeWizSettingsPane({ settings, onChange }: CodeWizSettingsPaneProps) {
	return (
		<div className={styles.settingsCard}>
			<div className={styles.settingsSectionHeading}>
				<h2 className={styles.settingsSectionTitle}>
					<SidebarIcon type="codewiz" />
					Codewiz 设置
				</h2>
				<p className={styles.settingsSectionDescription}>设置 Codewiz 的全局行为。</p>
			</div>

			<div className={styles.formGrid}>
				<div className={styles.toggleRow}>
					<label className={styles.checkboxLabel}>
						<input
							type="checkbox"
							checked={settings.enable}
							onChange={(event) => {
								onChange({ ...settings, enable: event.target.checked });
							}}
						/>
						<span>启用 Codewiz 功能</span>
					</label>
					<p className={styles.fieldHint}>关闭后保留配置，但不主动启用 Codewiz 扩展能力。</p>
				</div>

				<FormField
					label="埋点级别"
					description="off 关闭采集，metrics 只记录指标，verbose 用于本地调试。"
				>
					<SelectField
						label="埋点级别"
						ariaLabel="埋点级别"
						showLabel={false}
						size="wide"
						value={settings.telemetryLevel}
						options={TELEMETRY_OPTIONS}
						onChange={(value) => {
							onChange({
								...settings,
								telemetryLevel: value as CodeWizSettings['telemetryLevel'],
							});
						}}
					/>
				</FormField>
			</div>
		</div>
	);
}
