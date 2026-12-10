import { describe, expect, it } from 'vitest';
import { type ActivityGraph, graphAgents, layoutGraph, readsLabel, visibleNodes } from '../src/renderer/graph-layout';

const graph: ActivityGraph = {
  nodes: [
    { id: 'u', kind: 'user', label: 'You', at: 0 },
    { id: 'a1', kind: 'agent', agentId: 'A', label: 'Alice', at: 1 },
    { id: 'a2', kind: 'agent', agentId: 'B', label: 'Bob', at: 2 },
    { id: 'group:g2', groupId: 'g2', kind: 'group', agentId: 'A', label: 'second', at: 20, checkpointId: 'c2' },
    { id: 'group:g1', groupId: 'g1', kind: 'group', agentId: 'A', label: 'first', at: 10, checkpointId: 'c1' },
    { id: 'group:g3', groupId: 'g3', kind: 'group', agentId: 'B', label: 'old', at: 5, discarded: true },
    { id: 'e1', kind: 'event', agentId: 'A', groupId: 'g1', label: 'read a.txt', eventKind: 'read', at: 11 },
    { id: 'e2', kind: 'event', agentId: 'A', groupId: 'g1', label: 'wrote b.txt', eventKind: 'write', at: 12 },
  ],
  edges: [
    { id: 'x1', from: 'u', to: 'a1', kind: 'request' },
    { id: 'x2', from: 'group:g1', to: 'group:g3', kind: 'call', fromDiscarded: true },
    { id: 'x3', from: 'e2', to: 'a2', kind: 'task' },
    { id: 'x4', from: 'a1', to: 'group:g1', kind: 'contains' },
  ],
};
const base = { showDiscarded: false, expanded: new Set<string>(), readsShown: new Set<string>() };
const find = (l: ReturnType<typeof layoutGraph>, key: string) => l.items.find((i) => i.key === key)!;

describe('graph layout', () => {
  it('puts the user above the agents, side by side, with groups in time order', () => {
    const l = layoutGraph(graph, base);
    expect(find(l, 'u').y).toBeLessThan(find(l, 'a1').y);
    expect(find(l, 'a1').y).toBe(find(l, 'a2').y);
    expect(find(l, 'a2').x).toBeGreaterThan(find(l, 'a1').x);
    expect(find(l, 'group:g1').y).toBeLessThan(find(l, 'group:g2').y);
    expect(find(l, 'group:g1').x).toBe(find(l, 'a1').x);
  });
  it('hides discarded nodes and the edges that touch them, unless asked', () => {
    const l = layoutGraph(graph, base);
    expect(l.items.some((i) => i.key === 'group:g3')).toBe(false);
    expect(l.edges.map((e) => e.id)).not.toContain('x2');
    const all = layoutGraph(graph, { ...base, showDiscarded: true });
    expect(all.edges.find((e) => e.id === 'x2')?.discarded).toBe(true);
  });
  it('filters by agent but always keeps the user', () => {
    const ids = visibleNodes(graph, { showDiscarded: true, agents: new Set(['B']) }).map((n) => n.id);
    expect(ids).toEqual(['u', 'a2', 'group:g3']);
    expect(graphAgents(graph)).toEqual([{ id: 'A', name: 'Alice' }, { id: 'B', name: 'Bob' }]);
  });
  it('shows actions only when a group is open, with reads folded into one row', () => {
    expect(layoutGraph(graph, base).items.some((i) => i.type === 'event' || i.type === 'reads')).toBe(false);
    const open = layoutGraph(graph, { ...base, expanded: new Set(['group:g1']) });
    expect(open.items.filter((i) => i.type === 'event').map((i) => i.key)).toEqual(['e2']);
    expect(find(open, 'group:g1:reads').count).toBe(1);
    expect(find(open, 'group:g2').y).toBeGreaterThan(find(layoutGraph(graph, base), 'group:g2').y);
    const reads = layoutGraph(graph, { ...base, expanded: new Set(['group:g1']), readsShown: new Set(['group:g1']) });
    expect(reads.items.filter((i) => i.type === 'event').map((i) => i.key)).toEqual(['e2', 'e1']);
  });
  it('ends an edge at the folded group when its action is not shown', () => {
    const l = layoutGraph(graph, base);
    expect(l.edges.map((e) => e.id).sort()).toEqual(['x1', 'x3']);
    expect(l.edges.every((e) => /^M [\d.]+ [\d.]+ C/.test(e.path))).toBe(true);
  });
  it('words the read count', () => {
    expect(readsLabel(1)).toBe('1 read');
    expect(readsLabel(4)).toBe('4 reads');
  });
});
