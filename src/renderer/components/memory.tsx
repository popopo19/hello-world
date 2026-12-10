import { useState } from 'react';
import type { AgentInstance, MemoryEntry } from '../../shared/types';
import { api } from '../client';
import { useAction, useLive } from '../hooks';
import { when } from '../labels';
import { Markdown } from './markdown';

const TYPE: Record<MemoryEntry['type'], string> = { summary: 'Task summary', fact: 'Saved by the agent', compacted: 'Merged from older entries' };

export function MemoryTab({ agent }: { agent: AgentInstance }) {
  const entries = useLive(agent.id, () => api.listMemory(agent.id));
  if (!entries) return <div className="scroll" />;
  return (
    <div className="scroll">
      <p className="hint">Only {agent.name} can see these. The relevant ones are shown to it at the start of each task.</p>
      {entries.length === 0 && <p className="hint">Nothing yet. A summary is saved after each task.</p>}
      {entries.toReversed().map((e) => <Entry key={e.id} agent={agent} entry={e} />)}
    </div>
  );
}

function Entry({ agent, entry }: { agent: AgentInstance; entry: MemoryEntry }) {
  const [draft, setDraft] = useState<string | null>(null);
  const { busy, act } = useAction();
  return (
    <article className="entry">
      <div className="row">
        <small>{TYPE[entry.type]}, {when(entry.createdAt)}{entry.type !== 'compacted' && entry.updatedAt !== entry.createdAt && ', edited'}</small>
        {draft === null && <span className="links">
          <button className="link" onClick={() => setDraft(entry.text)}>Edit</button>
          <button className="link danger" disabled={busy} onClick={() => act(() => api.deleteMemory(agent.id, entry.id))}>Delete</button>
        </span>}
      </div>
      {draft === null ? <Markdown text={entry.text} /> : <>
        <textarea aria-label="Memory" rows={5} value={draft} onChange={(e) => setDraft(e.target.value)} />
        <div className="actions">
          <button onClick={() => setDraft(null)}>Cancel</button>
          <button className="primary" disabled={busy || !draft.trim()} onClick={() => act(async () => { await api.updateMemory(agent.id, entry.id, draft); setDraft(null); })}>Save</button>
        </div>
      </>}
    </article>
  );
}
