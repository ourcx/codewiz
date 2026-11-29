import {
	EXECUTION_PERMISSION_OPTIONS,
	isExecutionPermissionMode,
	resolveExecutionPermissionMode,
} from '../../../shared/execution-permissions';
import {
	TERMINAL_ALLOW_OPTIONS,
	TERMINAL_DENY_OPTIONS,
	type TerminalSettings,
} from '../../../integrations/llm/settings';
import { SelectField } from '../../components/SelectField';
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

	const mode = resolveExecutionPermissionMode(settings.permissionMode);

	return (
		<div className={styles.settingsCard}>
			<div className={styles.settingsSectionHeading}>
				<h2 className={styles.settingsSectionTitle}>终端设置</h2>
				<p className={styles.settingsSectionDescription}>
					选择 AI 终端工具允许使用的命令，以及需要直接拦截的危险模式。
				</p>
			</div>

			<div className={styles.terminalSettingsList}>
				<section className={styles.terminalSettingItem} aria-labelledby="terminal-sandbox-title">
					<h3 id="terminal-sandbox-title" className={styles.fieldLabel}>
						沙箱
					</h3>
					<SelectField
						label="权限模式"
						value={mode}
						options={[...EXECUTION_PERMISSION_OPTIONS]}
						onChange={(value) => {
							if (isExecutionPermissionMode(value)) {
								onChange({
									...settings,
									permissionMode: value,
									sandboxEnabled: value !== 'full-access',
								});
							}
						}}
					/>
					<p className={styles.helpText} role={mode === 'full-access' ? 'status' : undefined}>
						{mode === 'ask' && 'Codex 可写工作区。写入外部位置或访问网络需要你批准。'}
						{mode === 'auto-review' &&
							'Codex 由内置审查器处理审批。内置终端自动放行可识别的只读命令。'}
						{mode === 'full-access' &&
							'Codex 可访问本机账户可访问的文件和网络。内置终端仍执行配置的拦截规则。'}
					</p>
					<p className={styles.helpText}>
						单个参与者执行时使用所选权限。多人协作和独立验收保持只读。TraeX
						后台在受限模式下按工作区权限执行。
					</p>
					{mode !== 'full-access' && (
						<SelectField
							label="内置终端网络"
							value={settings.sandboxNetworkAccess}
							options={[
								{ value: 'deny', label: '禁止访问网络' },
								{ value: 'allow', label: '允许访问网络' },
							]}
							onChange={(value) => {
								onChange({
									...settings,
									sandboxNetworkAccess: value === 'allow' ? 'allow' : 'deny',
								});
							}}
						/>
					)}
					{mode !== 'full-access' && (
						<SelectField
							label="子代理网络"
							value={settings.subAgentNetworkAccess}
							options={[
								{ value: 'allow', label: '允许访问远程模型（推荐）' },
								{ value: 'deny', label: '禁止访问网络' },
							]}
							onChange={(value) => {
								onChange({
									...settings,
									subAgentNetworkAccess: value === 'deny' ? 'deny' : 'allow',
								});
							}}
						/>
					)}
				</section>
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
					</div>
				</section>
				<section className={styles.terminalSettingItem} aria-labelledby="terminal-allow-title">
					<h3 id="terminal-allow-title" className={styles.fieldLabel}>
						允许的命令
					</h3>
					<p className={styles.fieldHint}>
						勾选的命令可按当前权限模式运行，其余命令在受限模式下需要批准。
					</p>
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
