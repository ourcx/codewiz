import {
	TERMINAL_ALLOW_OPTIONS,
	TERMINAL_DENY_OPTIONS,
	type TerminalSettings,
} from '../../../integrations/llm/settings';
import { TextInput } from '../../components/TextInput';
import styles from '../style.module.css';

type TerminalSettingsPaneProps = {
	settings: TerminalSettings;
	onChange: (settings: TerminalSettings) => void;
};

export function TerminalSettingsPane({ settings, onChange }: TerminalSettingsPaneProps) {
	const toggleRule = (kind: 'allow' | 'deny', value: string) => {
		const current = settings[kind];
		const next = current.includes(value)
			? current.filter((item) => item !== value)
			: [...current, value];
		onChange({ ...settings, [kind]: next });
	};

	return (
		<div className={styles.settingsCard}>
			<div className={styles.settingsSectionHeading}>
				<h2 className={styles.settingsSectionTitle}>终端设置</h2>
				<p className={styles.settingsSectionDescription}>
					选择 AI 终端工具允许使用的命令，以及需要直接拦截的危险模式。
				</p>
			</div>

			<div className={styles.terminalSettingsList}>
				<section className={styles.terminalSettingItem} aria-labelledby="terminal-runtime-title">
					<h3 id="terminal-runtime-title" className={styles.fieldLabel}>
						执行限制
					</h3>
					<div className={styles.terminalRuntimeGrid}>
						<label className={styles.formField}>
							<span className={styles.fieldLabel}>Shell 集成超时（秒）</span>
							<TextInput
								type="number"
								min={1}
								max={120}
								value={settings.shellIntegrationTimeoutSeconds}
								onChange={(value) => {
									onChange({
										...settings,
										shellIntegrationTimeoutSeconds: Number(value) || 4,
									});
								}}
							/>
							<span className={styles.fieldHint}>
								设置 Shell 集成激活后，等待命令开始执行的最长时间。
							</span>
						</label>
						<label className={styles.formField}>
							<span className={styles.fieldLabel}>终端输出限制（行）</span>
							<TextInput
								type="number"
								min={1}
								max={10000}
								value={settings.outputLimitLines}
								onChange={(value) => {
									onChange({
										...settings,
										outputLimitLines: Number(value) || 500,
									});
								}}
							/>
							<span className={styles.fieldHint}>限制实时终端输出和回传给模型的最大行数。</span>
						</label>
						<label className={styles.formField}>
							<span className={styles.fieldLabel}>子代理超时（秒）</span>
							<TextInput
								type="number"
								min={30}
								max={3600}
								value={settings.subAgentTimeoutSeconds}
								onChange={(value) => {
									onChange({
										...settings,
										subAgentTimeoutSeconds: Number(value) || 600,
									});
								}}
							/>
							<span className={styles.fieldHint}>
								控制 sub_agent 最长运行时间。sub_agent 通常比普通终端命令更久。
							</span>
						</label>
					</div>
				</section>
				<section className={styles.terminalSettingItem} aria-labelledby="terminal-allow-title">
					<h3 id="terminal-allow-title" className={styles.fieldLabel}>
						允许的命令
					</h3>
					<p className={styles.fieldHint}>未勾选的命令会被命令守卫拦截。</p>
					<div className={styles.terminalRuleGrid}>
						{TERMINAL_ALLOW_OPTIONS.map((option) => (
							<label key={option.value} className={styles.checkboxLabel}>
								<input
									type="checkbox"
									checked={settings.allow.includes(option.value)}
									onChange={() => toggleRule('allow', option.value)}
								/>
								<span>{option.label}</span>
							</label>
						))}
					</div>
				</section>

				<section className={styles.terminalSettingItem} aria-labelledby="terminal-deny-title">
					<h3 id="terminal-deny-title" className={styles.fieldLabel}>
						直接拦截的危险模式
					</h3>
					<p className={styles.fieldHint}>
						取消勾选会允许对应模式进入后续审批，请只在明确了解风险时调整。
					</p>
					<div className={styles.terminalRuleGrid}>
						{TERMINAL_DENY_OPTIONS.map((option) => (
							<label key={option.value} className={styles.checkboxLabel}>
								<input
									type="checkbox"
									checked={settings.deny.includes(option.value)}
									onChange={() => toggleRule('deny', option.value)}
								/>
								<span>{option.label}</span>
							</label>
						))}
						{/** 添加自定义拦截的命令 */}
						<label className={styles.formField}>
							<span className={styles.fieldLabel}>自定义拦截的命令</span>
							<TextInput
								type="text"
								placeholder="例如 rm、git push；多个命令用逗号或换行分隔"
								value={settings.customDenyCommand}
								onChange={(value) => {
									onChange({
										...settings,
										customDenyCommand: value,
									});
								}}
							/>
							<span className={styles.fieldHint}>
								命令按前缀匹配，命中后直接拦截，不会进入审批流程。
							</span>
						</label>
					</div>
				</section>
			</div>
		</div>
	);
}
