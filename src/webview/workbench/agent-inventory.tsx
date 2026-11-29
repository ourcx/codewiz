import { useState } from 'react';
import type { CapabilityKind } from '../../shared/agent-capabilities.js';
import { TASK_BACKEND_LABEL, type TaskBackend } from '../../shared/agent-routing.js';
import type { WorkbenchHostMessage } from '../../shared/workbench.js';
import { Button } from '../components/Button';
import { TextInput } from '../components/TextInput';
import styles from './style.module.css';

export type InventoryState = Extract<WorkbenchHostMessage, { type: 'capability-inventory' }>;
export type CapabilitySource = TaskBackend | 'saved';

const categories: Record<CapabilityKind, string> = {
	skill: 'Skills',
	mcp: 'MCP',
	plugin: '插件',
	command: '命令',
	agent: '子代理',
	instruction: '指令',
};
const kinds = Object.keys(categories) as CapabilityKind[];

export function AgentInventory({
	agent,
	state,
	refresh,
}: {
	agent: TaskBackend;
	state?: InventoryState;
	refresh: () => void;
}) {
	const [query, setQuery] = useState('');
	const [filter, setFilter] = useState<CapabilityKind>();
	const entry = state?.inventory?.agents.find((item) => item.agent === agent);
	const resources = entry?.resources ?? [];
	const counts = new Map<CapabilityKind, number>();
	for (const resource of resources) {
		counts.set(resource.kind, (counts.get(resource.kind) ?? 0) + 1);
	}
	const search = query.trim().toLowerCase();
	const visible = resources
		.filter(
			(resource) =>
				(!filter || resource.kind === filter) &&
				[resource.name, resource.scope, resource.path].some((value) =>
					value?.toLowerCase().includes(search),
				),
		)
		.sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind) || a.name.localeCompare(b.name));

	return (
		<section className={styles.inventory} aria-label={TASK_BACKEND_LABEL[agent] + ' 能力清单'}>
			<div className={styles.detailHeading}>
				<div>
					<h2>{TASK_BACKEND_LABEL[agent]}</h2>
					<p className={styles.meta} role="status">
						{state?.refreshing || !state
							? '正在读取配置…'
							: state.inventory
								? `${entry?.mode === 'native' ? 'CLI 查询' : '本机配置'} · 更新于 ${new Date(state.inventory.updatedAt).toLocaleTimeString('zh-CN')}`
								: ''}
					</p>
				</div>
				<Button disabled={state?.refreshing ?? true} onClick={refresh}>
					刷新
				</Button>
			</div>
			{state?.error && (
				<p role="alert" className={styles.meta}>
					{state.error}
				</p>
			)}
			{entry?.notice && <p className={styles.meta}>{entry.notice}</p>}
			{entry && (
				<>
					{entry.settings.length > 0 && (
						<dl className={styles.inventorySettings} aria-label="当前配置">
							{entry.settings.map(({ label, value }) => (
								<div key={label}>
									<dt>{label}</dt>
									<dd>{value}</dd>
								</div>
							))}
						</dl>
					)}
					{resources.length === 0 ? (
						<p className={styles.meta}>当前未发现能力条目。</p>
					) : (
						<>
							<div className={styles.inventoryControls}>
								<nav className={styles.tabs} aria-label="能力类型">
									<Button aria-pressed={!filter} onClick={() => setFilter(undefined)}>
										全部 {resources.length}
									</Button>
									{kinds
										.filter((kind) => counts.has(kind) || filter === kind)
										.map((kind) => (
											<Button
												key={kind}
												aria-pressed={filter === kind}
												onClick={() => setFilter(kind)}
											>
												{categories[kind]} {counts.get(kind) ?? 0}
											</Button>
										))}
								</nav>
								<TextInput
									type="search"
									aria-label="搜索能力"
									placeholder="搜索名称或路径"
									value={query}
									onChange={setQuery}
								/>
							</div>
							{visible.length === 0 ? (
								<p className={styles.meta}>没有符合条件的条目。</p>
							) : (
								<ul className={styles.inventoryList}>
									{visible.map((resource) => (
										<li
											key={JSON.stringify([
												resource.kind,
												resource.name,
												resource.scope,
												resource.path,
											])}
										>
											<span className={styles.meta}>{categories[resource.kind]}</span>
											<div>
												<strong>{resource.name}</strong>
												{resource.path && <p className={styles.meta}>{resource.path}</p>}
											</div>
											<span className={styles.meta}>
												{[
													resource.scope,
													resource.transport,
													resource.enabled === false
														? '已禁用'
														: resource.enabled === true
															? '已启用'
															: undefined,
												]
													.filter(Boolean)
													.join(' · ')}
											</span>
										</li>
									))}
								</ul>
							)}
						</>
					)}
				</>
			)}
		</section>
	);
}
