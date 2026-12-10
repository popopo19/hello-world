/** Pure layout for the activity graph: no React, so it is unit tested. */

// TODO: replace with the types from src/shared once the backend has landed them.
export type GraphNode = {
  id: string; kind: 'user' | 'agent' | 'group' | 'event'; agentId?: string; label: string;
  eventKind?: 'read' | 'write' | 'update' | 'delete' | 'command' | 'commit' | 'message' | 'call' | 'task';
  groupId?: string; at: number; checkpointId?: string; discarded?: boolean; running?: boolean;
};
export type GraphEdge = { id: string; from: string; to: string; kind: 'contains' | 'request' | 'call' | 'task' | 'next'; fromDiscarded?: boolean };
export type ActivityGraph = { nodes: GraphNode[]; edges: GraphEdge[] };

export type LayoutOptions = {
  showDiscarded: boolean;
  /** Agent ids to show. undefined = all. */
  agents?: ReadonlySet<string>;
  /** Group ids whose actions are open. */
  expanded: ReadonlySet<string>;
  /** Group ids whose reads are listed one by one. */
  readsShown: ReadonlySet<string>;
};

export type Placed = {
  key: string; type: 'user' | 'agent' | 'group' | 'event' | 'reads';
  node?: GraphNode; x: number; y: number; w: number; h: number;
  /** For 'reads': the group and how many. */
  groupId?: string; count?: number;
};
export type PlacedEdge = { id: string; kind: GraphEdge['kind']; discarded: boolean; path: string };
export type Layout = { items: Placed[]; edges: PlacedEdge[]; width: number; height: number };

export const SIZE = { lane: 310, node: 280, user: 40, agent: 40, group: 58, row: 26, gap: 22, pad: 20 } as const;

const byTime = (a: GraphNode, b: GraphNode) => a.at - b.at || a.id.localeCompare(b.id);

/** Which nodes are visible, given the filters. */
export function visibleNodes(graph: ActivityGraph, o: Pick<LayoutOptions, 'showDiscarded' | 'agents'>): GraphNode[] {
  return graph.nodes.filter((n) => (o.showDiscarded || !n.discarded) && (n.kind === 'user' || !o.agents || (n.agentId !== undefined && o.agents.has(n.agentId))));
}

export function layoutGraph(graph: ActivityGraph, o: LayoutOptions): Layout {
  const nodes = visibleNodes(graph, o);
  const shown = new Set(nodes.map((n) => n.id));
  const user = nodes.find((n) => n.kind === 'user');
  const agents = nodes.filter((n) => n.kind === 'agent').sort(byTime);
  const items: Placed[] = [];
  const at = new Map<string, Placed>();
  const put = (p: Placed) => { items.push(p); if (p.node) at.set(p.node.id, p); };

  const lanes = Math.max(agents.length, 1);
  const width = SIZE.pad * 2 + lanes * SIZE.lane - (SIZE.lane - SIZE.node);
  const userY = SIZE.pad;
  const agentY = userY + (user ? SIZE.user + SIZE.gap * 2 : 0);
  let bottom = agentY;

  agents.forEach((agent, i) => {
    const x = SIZE.pad + i * SIZE.lane;
    put({ key: agent.id, type: 'agent', node: agent, x, y: agentY, w: SIZE.node, h: SIZE.agent });
    let y = agentY + SIZE.agent + SIZE.gap;
    const groups = nodes.filter((n) => n.kind === 'group' && n.agentId === (agent.agentId ?? agent.id)).sort(byTime);
    for (const g of groups) {
      const events = nodes.filter((n) => n.kind === 'event' && n.groupId === g.id).sort(byTime);
      const open = o.expanded.has(g.id);
      const reads = events.filter((e) => e.eventKind === 'read');
      const others = events.filter((e) => e.eventKind !== 'read');
      const listReads = o.readsShown.has(g.id);
      const rows: Placed[] = [];
      let ry = y + SIZE.group;
      if (open) {
        const add = (e: GraphNode) => { rows.push({ key: e.id, type: 'event', node: e, x: x + 14, y: ry, w: SIZE.node - 14, h: SIZE.row }); ry += SIZE.row; };
        others.forEach(add);
        if (reads.length) {
          rows.push({ key: `${g.id}:reads`, type: 'reads', groupId: g.id, count: reads.length, x: x + 14, y: ry, w: SIZE.node - 14, h: SIZE.row });
          ry += SIZE.row;
          if (listReads) reads.forEach(add);
        }
      }
      const h = ry - y + (open && rows.length ? 4 : 0);
      put({ key: g.id, type: 'group', node: g, x, y, w: SIZE.node, h });
      rows.forEach(put);
      y += h + SIZE.gap;
    }
    bottom = Math.max(bottom, y);
  });
  if (!agents.length) bottom = agentY + SIZE.gap;

  if (user) put({ key: user.id, type: 'user', node: user, x: (width - SIZE.node) / 2, y: userY, w: SIZE.node, h: SIZE.user });

  // Where an edge ends: the node itself, or the group around it when that is folded up.
  const spot = (id: string): Placed | undefined => {
    const p = at.get(id);
    if (p) return p;
    const n = graph.nodes.find((x) => x.id === id);
    return n?.groupId && shown.has(n.id) ? at.get(n.groupId) : undefined;
  };
  const edges: PlacedEdge[] = [];
  for (const e of graph.edges) {
    if (e.kind === 'contains') continue;
    const a = spot(e.from), b = spot(e.to);
    if (!a || !b || a === b) continue;
    const discarded = !!e.fromDiscarded || !!a.node?.discarded || !!b.node?.discarded;
    edges.push({ id: e.id, kind: e.kind, discarded, path: edgePath(a, b) });
  }
  return { items, edges, width: Math.max(width, SIZE.node + SIZE.pad * 2), height: bottom + SIZE.pad };
}

/** A curve from one box to another, leaving by the side that faces it. */
export function edgePath(a: Placed, b: Placed): string {
  const ax = a.x + a.w / 2, bx = b.x + b.w / 2;
  if (Math.abs(ax - bx) < 10) {
    const down = a.y <= b.y;
    const [y1, y2] = down ? [a.y + a.h, b.y] : [a.y, b.y + b.h];
    const c = (y2 - y1) / 2;
    return `M ${ax} ${y1} C ${ax} ${y1 + c}, ${bx} ${y2 - c}, ${bx} ${y2}`;
  }
  const right = ax < bx;
  const x1 = right ? a.x + a.w : a.x, x2 = right ? b.x : b.x + b.w;
  const y1 = a.y + a.h / 2, y2 = b.y + b.h / 2;
  const c = Math.max(40, Math.abs(x2 - x1) / 2) * (right ? 1 : -1);
  return `M ${x1} ${y1} C ${x1 + c} ${y1}, ${x2 - c} ${y2}, ${x2} ${y2}`;
}

/** "3 reads" or "1 read". */
export const readsLabel = (n: number) => `${n} ${n === 1 ? 'read' : 'reads'}`;

/** The agents that appear in a graph, for the filter. */
export function graphAgents(graph: ActivityGraph): { id: string; name: string }[] {
  return graph.nodes.filter((n) => n.kind === 'agent' && n.agentId).sort(byTime).map((n) => ({ id: n.agentId!, name: n.label }));
}
