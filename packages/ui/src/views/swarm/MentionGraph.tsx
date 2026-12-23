import React from 'react';
import clsx from 'clsx';
import { AGENT_AVATAR_DATA_URIS, resolveAgentAvatarPreset } from '../../assets/index.js';
import { EmptyState } from '../../components/index.js';
import type { SwarmMemberItem, SwarmMessageItem } from '../../models/workbench.js';
import { computeMentionGraph } from '../../utils/swarm-helpers.js';
import styles from './style.module.css';

export interface MentionGraphProps {
	members: readonly SwarmMemberItem[];
	messages: readonly SwarmMessageItem[];
	selectedMember?: string;
	onSelectMember?: (name: string) => void;
	className?: string;
}

function formatNodeName(name: string): string {
	if (name === 'coordinator') {
		return 'Coordinator';
	}
	return name.length > 12 ? `${name.slice(0, 11)}…` : name;
}

export function MentionGraph({
	members,
	messages,
	selectedMember,
	onSelectMember,
	className,
}: MentionGraphProps) {
	const rawId = React.useId();
	const uid = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
	const markerDefaultId = `cw-mg-arrow-${uid}`;
	const markerActiveId = `cw-mg-arrow-active-${uid}`;

	const layout = React.useMemo(
		() => computeMentionGraph(members, messages, 360, 268),
		[members, messages],
	);

	const memberByName = React.useMemo(
		() => new Map(members.map((member) => [member.name, member])),
		[members],
	);

	if (layout.nodes.length === 0) {
		return (
			<EmptyState
				title="暂无协作拓扑"
				description="当蜂巢成员通过 @mention 互相交接任务时，这里会展示消息流向与频次。"
			/>
		);
	}

	const nodeByName = new Map(layout.nodes.map((node) => [node.name, node]));

	return (
		<div className={clsx(styles.graphWrap, className)}>
			<svg
				viewBox={`0 0 ${layout.width} ${layout.height}`}
				className={styles.graphSvg}
				role="img"
				aria-label="蜂巢 @mention 协作关系图"
			>
				<defs>
					<marker
						id={markerDefaultId}
						viewBox="0 0 10 10"
						refX="8.5"
						refY="5"
						markerWidth="5.5"
						markerHeight="5.5"
						orient="auto-start-reverse"
					>
						<path d="M 0 1.5 L 9.5 5 L 0 8.5 z" className={styles.graphArrowDefault} />
					</marker>
					<marker
						id={markerActiveId}
						viewBox="0 0 10 10"
						refX="8.5"
						refY="5"
						markerWidth="6"
						markerHeight="6"
						orient="auto-start-reverse"
					>
						<path d="M 0 1.5 L 9.5 5 L 0 8.5 z" className={styles.graphArrowActive} />
					</marker>
					{layout.nodes.map((node, index) => {
						const r = node.role === 'coordinator' ? 20 : 17;
						const rx = Math.round(r * 0.58);
						return (
							<clipPath key={node.name} id={`cw-mg-clip-${uid}-${index}`}>
								<rect x={node.x - r} y={node.y - r} width={r * 2} height={r * 2} rx={rx} />
							</clipPath>
						);
					})}
				</defs>

				{layout.edges.map((edge) => {
					const from = nodeByName.get(edge.from);
					const to = nodeByName.get(edge.to);
					if (!from || !to) {
						return null;
					}
					const fromR = from.role === 'coordinator' ? 20 : 17;
					const toR = to.role === 'coordinator' ? 20 : 17;
					const dx = to.x - from.x;
					const dy = to.y - from.y;
					const dist = Math.hypot(dx, dy) || 1;
					const sx = from.x + (dx / dist) * (fromR + 5);
					const sy = from.y + (dy / dist) * (fromR + 5);
					const ex = to.x - (dx / dist) * (toR + 8);
					const ey = to.y - (dy / dist) * (toR + 8);

					// Curve offset keeps bidirectional edges visually distinct.
					const nx = -dy / dist;
					const ny = dx / dist;
					const cx = (sx + ex) / 2 + nx * 18;
					const cy = (sy + ey) / 2 + ny * 18;
					// True quadratic Bezier midpoint (t = 0.5) for crisp badge placement.
					const labelX = 0.25 * sx + 0.5 * cx + 0.25 * ex;
					const labelY = 0.25 * sy + 0.5 * cy + 0.25 * ey;
					const active = selectedMember === edge.from || selectedMember === edge.to;

					return (
						<g key={edge.id}>
							<path
								d={`M ${sx} ${sy} Q ${cx} ${cy} ${ex} ${ey}`}
								className={clsx(styles.graphEdge, active && styles.graphEdgeActive)}
								strokeWidth={Math.min(3.2, 1.2 + edge.count * 0.45)}
								markerEnd={`url(#${active ? markerActiveId : markerDefaultId})`}
							/>
							<rect
								x={labelX - 9}
								y={labelY - 7}
								width={18}
								height={14}
								rx={7}
								className={clsx(styles.graphEdgePill, active && styles.graphEdgePillActive)}
							/>
							<text
								x={labelX}
								y={labelY + 3.2}
								className={clsx(styles.graphEdgeLabel, active && styles.graphEdgeLabelActive)}
								textAnchor="middle"
							>
								{edge.count}
							</text>
						</g>
					);
				})}

				{layout.nodes.map((node, index) => {
					const r = node.role === 'coordinator' ? 20 : 17;
					const rx = Math.round(r * 0.58);
					const isSelected = selectedMember === node.name;
					const preset = resolveAgentAvatarPreset({ name: node.name, role: node.role });
					const avatarUri = AGENT_AVATAR_DATA_URIS[preset];
					const memberMeta = memberByName.get(node.name);
					const stateClass = node.stalled
						? styles.graphNodeStalled
						: node.state === 'working'
							? styles.graphNodeWorking
							: node.state === 'waiting'
								? styles.graphNodeWaiting
								: node.state === 'killed'
									? styles.graphNodeKilled
									: undefined;

					const dotClass = node.stalled
						? styles.graphStatusStalled
						: node.state === 'working'
							? styles.graphStatusWorking
							: node.state === 'waiting'
								? styles.graphStatusWaiting
								: node.state === 'killed'
									? styles.graphStatusKilled
									: styles.graphStatusStopped;

					return (
						<g
							key={node.name}
							className={clsx(styles.graphNode, node.state === 'killed' && styles.graphNodeMuted)}
							onClick={() => onSelectMember?.(node.name)}
						>
							{isSelected || node.state === 'working' ? (
								<rect
									x={node.x - r - 4}
									y={node.y - r - 4}
									width={(r + 4) * 2}
									height={(r + 4) * 2}
									rx={rx + 3}
									className={clsx(styles.graphNodeHalo, isSelected && styles.graphNodeHaloSelected)}
								/>
							) : null}

							<rect
								x={node.x - r}
								y={node.y - r}
								width={r * 2}
								height={r * 2}
								rx={rx}
								className={styles.graphNodeBg}
							/>

							<image
								href={avatarUri}
								x={node.x - r - 2}
								y={node.y - r - 2}
								width={(r + 2) * 2}
								height={(r + 2) * 2}
								preserveAspectRatio="xMidYMid slice"
								clipPath={`url(#cw-mg-clip-${uid}-${index})`}
							/>

							<rect
								x={node.x - r}
								y={node.y - r}
								width={r * 2}
								height={r * 2}
								rx={rx}
								className={clsx(
									styles.graphNodeRing,
									stateClass,
									isSelected && styles.graphNodeRingSelected,
								)}
							/>

							<circle
								cx={node.x + r - 2}
								cy={node.y + r - 2}
								r={4}
								className={clsx(styles.graphStatusDot, dotClass)}
							/>

							<text x={node.x} y={node.y + r + 13} className={styles.graphNodeLabel}>
								{formatNodeName(node.name)}
							</text>

							<title>
								{`@${node.name} (${node.role}${memberMeta ? ` · ${memberMeta.backend}` : ''} · ${node.state}) | 收到 ${node.inCount} · 发出 ${node.outCount}`}
							</title>
						</g>
					);
				})}
			</svg>

			<div className={styles.graphLegend}>
				<span className={styles.graphLegendStats}>
					<span>{layout.nodes.length} 成员</span>
					<span>·</span>
					<span>{layout.edges.length} 协作边</span>
				</span>
				<span>点击头像按成员过滤</span>
			</div>
		</div>
	);
}
