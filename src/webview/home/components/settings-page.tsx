import React from 'react';

import type { LLMConfigurationViewModel, LLMSettings } from '../../../integrations/llm';
import { Button } from '../../components/Button';
import { SelectField } from '../../components/SelectField';
import { TextInput } from '../../components/TextInput';
import styles from '../style.module.css';

type SettingsPageProps = {
	viewModel: LLMConfigurationViewModel;
	onBack: () => void;
	onSave: (settings: LLMSettings) => void;
};

// 设置页只负责编辑配置和触发保存，不直接依赖 VS Code API。
// 真正的持久化由扩展侧处理，这样页面层保持纯 UI。
export function SettingsPage({ viewModel, onBack, onSave }: SettingsPageProps) {
	const [settings, setSettings] = React.useState<LLMSettings>(viewModel.settings);
	const CUSTOM_MODEL_OPTION_VALUE = '__custom_model__';
	const [useCustomModel, setUseCustomModel] = React.useState(false);

	React.useEffect(() => {
		// 扩展侧下发新配置后，页面表单需要同步刷新。
		setSettings(viewModel.settings);
		setUseCustomModel(false);
	}, [viewModel]);

	const providerMeta =
		viewModel.providers.find((provider) => provider.id === settings.providerId) ??
		viewModel.provider;
	const modelOptions = providerMeta.models;
	const isCustomModel =
		Boolean(settings.model.trim()) &&
		!modelOptions.some((option) => option.value === settings.model);
	const showCustomModelInput = useCustomModel || isCustomModel;
	const modelSelectOptions = [
		...modelOptions,
		{
			value: CUSTOM_MODEL_OPTION_VALUE,
			label: '自定义模型',
			description: '手动填写兼容网关里的模型 ID。',
		},
	];

	const updateSettings = (patch: Partial<LLMSettings>) => {
		// 统一做局部更新，避免每个字段都手写一份 setState 合并逻辑。
		setSettings((current) => ({
			...current,
			...patch,
		}));
	};

	return (
		<section className={styles.settingsPage} aria-labelledby="settings-page-title">
			<div className={styles.settingsHeader}>
				<div>
					<p className={styles.settingsEyebrow}>配置你的 AI 基座</p>
					<h1 id="settings-page-title" className={styles.settingsTitle}>
						设置
					</h1>
				</div>
				<div className={styles.settingsHeaderActions}>
					<Button className={styles.secondaryButton} onClick={onBack}>
						返回
					</Button>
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

			<div className={styles.settingsCard}>
				<div className={styles.settingsSectionHeading}>
					<h2 className={styles.settingsSectionTitle}>API 配置</h2>
					<p className={styles.settingsSectionDescription}>
						当前 LLM 的实现统一走 `src/chat`，这里配置 provider、模型和请求地址即可。
					</p>
				</div>

				<div className={styles.formGrid}>
					<FormField label="API 协议" description={providerMeta.description}>
						<SelectField
							label="API 协议"
							ariaLabel="API 协议"
							showLabel={false}
							size="wide"
							value={settings.providerId}
							options={viewModel.providerOptions}
							onChange={(nextValue) => {
								const nextProviderId = nextValue as LLMSettings['providerId'];
								const nextProvider = viewModel.providers.find(
									(provider) => provider.id === nextProviderId,
								);

								// 切换 provider 后，把模型和默认请求地址一并重置到新 provider 的推荐值。
								updateSettings({
									providerId: nextProviderId,
									protocol: nextProvider?.defaultProtocol ?? settings.protocol,
									model: nextProvider?.models[0]?.value ?? '',
									useCustomBaseUrl: false,
									baseUrl: nextProvider?.defaultBaseUrl ?? '',
								});
								setUseCustomModel(false);
							}}
						/>
					</FormField>

					<FormField label={providerMeta.apiKeyLabel} description="密钥仅保存在本地扩展存储中。">
						<TextInput
							type="password"
							placeholder={providerMeta.apiKeyPlaceholder}
							value={settings.apiKey}
							onChange={(value) => {
								updateSettings({ apiKey: value });
							}}
						/>
					</FormField>

					<FormField
						label="模型"
						description="可以直接选预设模型，也可以切到自定义模型手动填写模型 ID。"
					>
						<SelectField
							label="模型"
							ariaLabel="模型"
							showLabel={false}
							size="wide"
							value={showCustomModelInput ? CUSTOM_MODEL_OPTION_VALUE : settings.model}
							options={modelSelectOptions}
							onChange={(nextValue) => {
								if (nextValue === CUSTOM_MODEL_OPTION_VALUE) {
									// 自定义模型是一个 UI 模式切换，不能只依赖 model 值本身判断，
									// 否则在用户还没来得及输入前会立刻退回预设模式。
									setUseCustomModel(true);
									return;
								}

								setUseCustomModel(false);
								updateSettings({ model: nextValue });
							}}
						/>
						{showCustomModelInput ? (
							<TextInput
								type="text"
								placeholder="例如 gpt-4.1-nano 或你的自定义部署名"
								value={settings.model}
								onChange={(value) => {
									updateSettings({ model: value });
								}}
							/>
						) : null}
					</FormField>

					<div className={styles.toggleRow}>
						<label className={styles.checkboxLabel}>
							<input
								type="checkbox"
								checked={settings.useCustomBaseUrl}
								onChange={(event) => {
									// 用户关闭自定义地址时，立即回退到 provider 预设地址。
									updateSettings({
										useCustomBaseUrl: event.target.checked,
										baseUrl: event.target.checked
											? settings.baseUrl || providerMeta.defaultBaseUrl
											: providerMeta.defaultBaseUrl,
									});
								}}
							/>
							<span>使用自定义请求地址</span>
						</label>
					</div>

					{settings.useCustomBaseUrl ? (
						<FormField
							label="请求地址"
							description="只有在你接私有网关、代理或自建兼容服务时需要修改。"
						>
							<TextInput
								type="text"
								placeholder={providerMeta.baseUrlPlaceholder}
								value={settings.baseUrl}
								onChange={(value) => {
									updateSettings({ baseUrl: value });
								}}
							/>
						</FormField>
					) : null}

					<FormField label="请求超时" description="单位毫秒，默认 60000。">
						<TextInput
							value={settings.timeoutMs}
							min={1000}
							step={1000}
							onChange={(value) => {
								updateSettings({
									timeoutMs: Number(value) || viewModel.settings.timeoutMs,
								});
							}}
						/>
					</FormField>

					<div className={styles.toggleRow}>
						<label className={styles.checkboxLabel}>
							<input
								type="checkbox"
								checked={settings.enableFallback}
								onChange={(event) => {
									updateSettings({ enableFallback: event.target.checked });
								}}
							/>
							<span>开启模型降级</span>
						</label>
						<p className={styles.fieldHint}>后续接入 fallback model 时可直接复用。</p>
					</div>
				</div>

				{providerMeta.websiteUrl ? (
					<p className={styles.helpText}>
						获取密钥：
						<a
							href={providerMeta.websiteUrl}
							target="_blank"
							rel="noreferrer"
							className={styles.inlineLink}
						>
							{providerMeta.websiteLabel ?? providerMeta.websiteUrl}
						</a>
					</p>
				) : null}
			</div>
		</section>
	);
}

type FormFieldProps = {
	label: string;
	description?: string;
	children: React.ReactNode;
};

function FormField({ label, description, children }: FormFieldProps) {
	return (
		<label className={styles.formField}>
			<span className={styles.fieldLabel}>{label}</span>
			{children}
			{description ? <span className={styles.fieldHint}>{description}</span> : null}
		</label>
	);
}
