import {
	MAX_CONTEXT_CHARS,
	MAX_MESSAGE_CHARS,
	MAX_OUTPUT_CHARS,
	MAX_REPORT_CHARS,
} from '../../../integrations/constant';
import { type CodeWizSettings } from '../../../integrations/llm';
import { TextInput } from '../../components/TextInput';
import { FormField } from '../../home/components/FormField';

import styles from '../style.module.css';
import { SidebarIcon } from './TabButton';

type SubAgentSettingsPaneProps = {
	codewizSettings: CodeWizSettings;
	onCodeWizChange: (settings: CodeWizSettings) => void;
};

export function SubAgentSettingsPane({
	codewizSettings,
	onCodeWizChange,
}: SubAgentSettingsPaneProps) {
	return (
		<div className={styles.settingsCard}>
			<div className={styles.settingsSectionHeading}>
				<h2 className={styles.settingsSectionTitle}>
					<SidebarIcon type="subagent" />
					子代理设置
				</h2>
				<p className={styles.settingsSectionDescription}>
					控制本地子代理的运行预算。子代理不会再拿到 sub_agent 工具，避免递归委托。
				</p>
			</div>

			<div className={styles.formGrid}>
				<div className={styles.terminalRuntimeGrid}>
					<FormField
						label="子代理默认超时（毫秒）"
						description="控制所有 sub_agent 的默认最长运行时间，最低 30000 毫秒。"
					>
						<TextInput
							type="number"
							min={30_000}
							max={3_600_000}
							step={1000}
							value={codewizSettings.defaultTimeoutMs}
							onChange={(value) => {
								onCodeWizChange({
									...codewizSettings,
									defaultTimeoutMs: Number(value) || 600_000,
								});
							}}
						/>
					</FormField>

					<FormField
						label="主 AI 子代理最大步数"
						description="控制 main-ai 子代理最多执行几轮“模型调用 + 工具调用”。"
					>
						<TextInput
							type="number"
							min={1}
							max={32}
							value={codewizSettings.subAgentMaxSteps}
							onChange={(value) => {
								onCodeWizChange({
									...codewizSettings,
									subAgentMaxSteps: Number(value) || 12,
								});
							}}
						/>
					</FormField>

					{/* 子代理最大输出字符数 */}
					<FormField label="子代理最大输出字符数" description="控制 sub_agent 最大输出字符数。">
						<TextInput
							type="number"
							min={1}
							max={MAX_OUTPUT_CHARS}
							value={codewizSettings.maxOutputChars}
							onChange={(value) => {
								onCodeWizChange({
									...codewizSettings,
									maxOutputChars: Number(value) || MAX_OUTPUT_CHARS,
								});
							}}
						/>
					</FormField>

					{/* 子代理最大上下文字符数 */}
					<FormField label="子代理最大上下文字符数" description="控制 sub_agent 最大上下文字符数。">
						<TextInput
							type="number"
							min={1}
							max={MAX_CONTEXT_CHARS}
							value={codewizSettings.maxContextChars}
							onChange={(value) => {
								onCodeWizChange({
									...codewizSettings,
									maxContextChars: Number(value) || MAX_CONTEXT_CHARS,
								});
							}}
						/>
					</FormField>

					{/* 子代理最大消息字符数 */}
					<FormField label="子代理最大消息字符数" description="控制 sub_agent 最大消息字符数。">
						<TextInput
							type="number"
							min={1}
							max={MAX_MESSAGE_CHARS}
							value={codewizSettings.maxMessageChars}
							onChange={(value) => {
								onCodeWizChange({
									...codewizSettings,
									maxMessageChars: Number(value) || MAX_MESSAGE_CHARS,
								});
							}}
						/>
					</FormField>

					{/* 子代理最大报告字符数 */}
					<FormField label="子代理最大报告字符数" description="控制 sub_agent 最大报告字符数。">
						<TextInput
							type="number"
							min={1}
							max={MAX_REPORT_CHARS}
							value={codewizSettings.maxReportChars}
							onChange={(value) => {
								onCodeWizChange({
									...codewizSettings,
									maxReportChars: Number(value) || MAX_REPORT_CHARS,
								});
							}}
						/>
					</FormField>
				</div>
			</div>
		</div>
	);
}
