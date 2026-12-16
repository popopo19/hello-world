import { useEffect, useState } from 'react';
import type { AgentInstance } from '../../shared/types';
import { api } from '../client';

/** The Identity tab's "Clones" setting for a group's head, or a note on a clone. Settings are shared by the whole group. */
export function CloneSettings({ agent, head }: { agent: AgentInstance; head: AgentInstance }) {
  const isClone = agent.id !== head.id;
  const count = head.cloneCount ?? 1;
  const [value, setValue] = useState(String(count));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { setValue(String(count)); }, [count]);
  const n = Number(value);
  const valid = Number.isInteger(n) && n >= 1 && n <= 1000;
  const apply = async () => {
    setBusy(true); setError('');
    try { await api.setCloneCount(head.id, n); } catch (e) { setError((e as Error).message); setValue(String(count)); } finally { setBusy(false); }
  };
  if (isClone) {
    return (
      <section aria-label="Clones">
        <h3>Clones</h3>
        <p className="hint">This is clone {agent.cloneIndex ?? '?'} of {count} of {head.name}. It has its own memory, branch and worktree. Identity and permissions are shared by the whole group: saving here changes all {count}. Change the number of clones on {head.name}.</p>
      </section>
    );
  }
  return (
    <section aria-label="Clones">
      <h3>Clones</h3>
      <div className="row">
        <label className="field"><span>Clones</span>
          <input type="number" min={1} step={1} value={value} onChange={(e) => { setValue(e.target.value); setError(''); }} />
        </label>
        <button type="button" disabled={busy || !valid || n === count} onClick={() => void apply()}>Set clones</button>
      </div>
      <p className="hint">1 or more (at most 1000). Each clone has its own memory, branch and worktree; identity and permissions are shared by the whole group.{count > 1 && ` Saving changes here changes all ${count}.`}</p>
      {error && <p className="warn" role="alert">{error}</p>}
    </section>
  );
}
