import React from 'react';
import clsx from 'clsx';
import { Card, Flex, IconButton, Switch, Text, Tooltip } from '@radix-ui/themes';
import { FilePlus2, Layers, RefreshCw, Trash2, X } from 'lucide-react';
import {
	Badge,
	Button,
	EmptyState,
	Panel,
	TextInput,
	type BadgeTone,
} from '../../components/index.js';
import type { ContextFreshnessState, ContextHubState } from '../../models/workbench.js';
import styles from './style.module.css';

export interface ContextHubViewProps {
	contextHub: ContextHubState;
	workspaceRoot?: string;
	compact?: boolean;
	onToggleRule?: (ruleId: string, enabled: boolean) => void;
	onAddFiles?: () => void;
	onRemoveEntry?: (entryId: string) => void;
	onClearEntries?: () => void;
	onCheckFreshness?: () => void;
	onUpsertMemory?: (key: string, value: string) => void;
	onDeleteMemory?: (key: string) => void;
	className?: string;
}

const FRESHNESS_META: Record<ContextFreshnessState, { label: string; tone: BadgeTone }> = {
	current: { label: '最新', tone: 'success' },
	changed: { label: '已变动', tone: 'warning' },
	unavailable: { label: '未核对', tone: 'neutral' },
};

export function ContextHubView({
	contextHub,
	workspaceRoot,
	compact = false,
	onToggleRule,
	onAddFiles,
	onRemoveEntry,
	onClearEntries,
	onCheckFreshness,
	onUpsertMemory,
	onDeleteMemory,
	className,
}: ContextHubViewProps) {
	const [memKey, setMemKey] = React.useState('');
	const [memValue, setMemValue] = React.useState('');

	const handleMemorySubmit = (event: React.FormEvent) => {
		event.preventDefault();
		const key = memKey.trim();
		const value = memValue.trim();
		if (!key || !value) {
			return;
		}
		onUpsertMemory?.(key, value);
		setMemKey('');
		setMemValue('');
	};

	const envEntries = Object.entries({
		...(workspaceRoot ? { workspace: workspaceRoot } : {}),
		...contextHub.environment,
	});

	if (compact) {
		return (
			<Flex direction="column" gap="3" className={className}>
				{contextHub.entries.length === 0 && contextHub.rules.length === 0 ? (
					<EmptyState
						icon={<Layers size={17} strokeWidth={1.7} />}
						title="暂无固定上下文"
						description="添加文件或规则后会自动同步给所有蜂巢成员。"
					/>
				) : (
					<>
						{contextHub.entries.map((entry) => {
							const fresh = entry.freshness ? FRESHNESS_META[entry.freshness] : undefined;
							return (
								<Card key={entry.id} size="1" variant="surface">
									<Flex align="center" justify="between" gap="2">
										<Flex direction="column" gap="1" minWidth="0">
											<Flex align="center" gap="1">
												<Text size="2" weight="medium" truncate>
													{entry.label}
												</Text>
												{fresh ? (
													<Badge tone={fresh.tone} size="sm">
														{fresh.label}
													</Badge>
												) : null}
											</Flex>
											{entry.path ? (
												<Text
													size="1"
													color="gray"
													truncate
													style={{ fontFamily: 'var(--cw-font-mono)' }}
												>
													{entry.path}
												</Text>
											) : null}
										</Flex>
										{onRemoveEntry ? (
											<IconButton
												size="1"
												variant="ghost"
												color="gray"
												onClick={() => onRemoveEntry(entry.id)}
											>
												<X size={12} />
											</IconButton>
										) : null}
									</Flex>
								</Card>
							);
						})}
						{contextHub.rules.map((rule) => (
							<Card key={rule.id} size="1" variant="surface">
								<Flex align="center" justify="between" gap="2">
									<Text size="2" weight="medium" truncate>
										{rule.title}
									</Text>
									<Badge tone={rule.enabled ? 'success' : 'neutral'} size="sm">
										{rule.enabled ? '启用' : '停用'}
									</Badge>
								</Flex>
							</Card>
						))}
					</>
				)}
			</Flex>
		);
	}

	return (
		<Flex direction="column" gap="4" className={clsx(styles.root, className)}>
			<Panel
				title="固定上下文"
				actions={
					<>
						{onCheckFreshness && contextHub.entries.length > 0 ? (
							<Tooltip content="核对文件新鲜度">
								<Button
									size="sm"
									variant="ghost"
									iconLeft={<RefreshCw size={12} />}
									onClick={onCheckFreshness}
								>
									刷新
								</Button>
							</Tooltip>
						) : null}
						{onAddFiles ? (
							<Button
								size="sm"
								variant="secondary"
								iconLeft={<FilePlus2 size={13} />}
								onClick={onAddFiles}
							>
								添加文件
							</Button>
						) : null}
						{onClearEntries && contextHub.entries.length > 0 ? (
							<Button size="sm" variant="ghost" onClick={onClearEntries}>
								清空
							</Button>
						) : null}
					</>
				}
			>
				{contextHub.entries.length === 0 ? (
					<EmptyState
						icon={<Layers size={18} strokeWidth={1.7} />}
						title="尚未固定上下文"
						description="添加源码文件或笔记后，所有 Agent 将共享同一份事实基准。"
						action={
							onAddFiles ? (
								<Button size="sm" variant="secondary" onClick={onAddFiles}>
									选择文件
								</Button>
							) : undefined
						}
					/>
				) : (
					<Flex direction="column" gap="2">
						{contextHub.entries.map((entry) => {
							const fresh = entry.freshness ? FRESHNESS_META[entry.freshness] : undefined;
							return (
								<div key={entry.id} className={styles.itemRow}>
									<Flex direction="column" gap="1" minWidth="0" style={{ flex: 1 }}>
										<Flex align="center" gap="2" wrap="wrap">
											<Badge tone="info" size="sm">
												{entry.kind}
											</Badge>
											<Text size="2" weight="medium">
												{entry.label}
											</Text>
											{fresh ? (
												<Badge tone={fresh.tone} size="sm">
													{fresh.label}
												</Badge>
											) : null}
										</Flex>
										{entry.path ? (
											<Text size="1" color="gray" style={{ fontFamily: 'var(--cw-font-mono)' }}>
												{entry.path}
												{entry.lineStart
													? `:${entry.lineStart}-${entry.lineEnd ?? entry.lineStart}`
													: ''}
											</Text>
										) : null}
										{entry.preview ? <pre className={styles.preview}>{entry.preview}</pre> : null}
									</Flex>
									{onRemoveEntry ? (
										<IconButton
											size="1"
											variant="ghost"
											color="gray"
											aria-label="移除"
											onClick={() => onRemoveEntry(entry.id)}
										>
											<X size={13} />
										</IconButton>
									) : null}
								</div>
							);
						})}
					</Flex>
				)}
			</Panel>

			<Panel title="全局规则">
				{contextHub.rules.length === 0 ? (
					<Text size="1" color="gray">
						启动后会自动扫描并载入工作区 AGENTS.md。
					</Text>
				) : (
					<Flex direction="column" gap="3">
						{contextHub.rules.map((rule) => (
							<div key={rule.id} className={styles.itemRow}>
								<Flex direction="column" gap="1" minWidth="0" style={{ flex: 1 }}>
									<Flex align="center" gap="2">
										<Text size="2" weight="medium">
											{rule.title}
										</Text>
										{rule.scope ? (
											<Badge tone="neutral" size="sm">
												{rule.scope}
											</Badge>
										) : null}
									</Flex>
									<pre className={styles.preview}>{rule.content}</pre>
								</Flex>
								<Switch
									size="1"
									checked={rule.enabled}
									onCheckedChange={(checked) => onToggleRule?.(rule.id, checked)}
								/>
							</div>
						))}
					</Flex>
				)}
			</Panel>

			<Panel title="共享记忆">
				<Flex direction="column" gap="3">
					{onUpsertMemory ? (
						<form className={styles.memoryForm} onSubmit={handleMemorySubmit}>
							<TextInput
								placeholder="键名，如 dev.port"
								value={memKey}
								onChange={setMemKey}
								required
							/>
							<TextInput
								placeholder="值，如 http://127.0.0.1:4876"
								value={memValue}
								onChange={setMemValue}
								required
							/>
							<Button
								size="md"
								variant="secondary"
								type="submit"
								disabled={!memKey.trim() || !memValue.trim()}
							>
								写入
							</Button>
						</form>
					) : null}

					{contextHub.memory.length === 0 ? (
						<Text size="1" color="gray">
							暂无共享记忆条目。
						</Text>
					) : (
						<Flex direction="column" gap="2">
							{contextHub.memory.map((item) => (
								<div key={item.key} className={styles.itemRow}>
									<Flex direction="column" gap="1" minWidth="0" style={{ flex: 1 }}>
										<Flex align="center" gap="2">
											<Text size="2" weight="medium" style={{ fontFamily: 'var(--cw-font-mono)' }}>
												{item.key}
											</Text>
											{item.updatedBy ? (
												<Badge tone="neutral" size="sm">
													{item.updatedBy}
												</Badge>
											) : null}
										</Flex>
										<Text size="1" color="gray">
											{item.value}
										</Text>
									</Flex>
									{onDeleteMemory ? (
										<IconButton
											size="1"
											variant="ghost"
											color="red"
											aria-label="删除"
											onClick={() => onDeleteMemory(item.key)}
										>
											<Trash2 size={13} />
										</IconButton>
									) : null}
								</div>
							))}
						</Flex>
					)}
				</Flex>
			</Panel>

			{envEntries.length > 0 ? (
				<Panel title="运行环境" variant="subtle" padding="compact">
					<dl className={styles.envGrid}>
						{envEntries.map(([key, value]) => (
							<div key={key}>
								<dt>{key}</dt>
								<dd>{value}</dd>
							</div>
						))}
					</dl>
				</Panel>
			) : null}
		</Flex>
	);
}
