import { useState } from 'react';
import type { Project } from '../../shared/types';
import { api } from '../client';
import { useAction, useLive } from '../hooks';
import { when } from '../labels';

export function Doc({ project }: { project: Project }) {
  const doc = useLive(project.id, () => api.getDoc(project.id));
  const [edit, setEdit] = useState<{ base: string; text: string } | null>(null);
  const [reason, setReason] = useState('');
  const [published, setPublished] = useState('');
  const { busy, act } = useAction();
  if (!doc) return <section className="pane" />;

  // With nothing unsaved, follow changes agents make.
  const base = edit?.base ?? doc.content;
  const text = edit?.text ?? doc.content;
  const changed = edit !== null && text !== base;
  const stale = changed && base !== doc.content;
  const write = (t: string) => { setPublished(''); setEdit(t === base && base === doc.content ? null : { base, text: t }); };
  return (
    <section className="pane">
      <div className="scroll doc">
        <div className="row"><h2>Project doc</h2>
          <button disabled={busy || changed} onClick={() => act(async () => setPublished(await api.publishDoc(project.id)))}>Commit to {project.defaultBranch} as PROJECT.md</button>
        </div>
        <p className="hint">Every agent is given this at the start of each task. {published && `Committed as ${published}.`}</p>
        <textarea className="mono" aria-label="Project doc" rows={22} value={text} onChange={(e) => write(e.target.value)} />
        {stale && <p className="warn">{doc.revisions[0]?.author ?? 'Someone'} changed the doc while you were editing. Copy anything you need, then load the latest version.</p>}
        <div className="row">
          <input aria-label="Reason for the change" placeholder="Reason for the change (optional)" value={reason} onChange={(e) => setReason(e.target.value)} />
          <button disabled={!changed} onClick={() => setEdit(null)}>{stale ? 'Load latest' : 'Discard'}</button>
          <button className="primary" disabled={busy || !changed || stale}
            onClick={() => act(async () => { await api.saveDoc(project.id, base, text, reason); setEdit(null); setReason(''); })}>Save doc</button>
        </div>
        <h3>History</h3>
        {doc.revisions.length === 0 && <p className="hint">No changes yet.</p>}
        {doc.revisions.map((r) => (
          <details key={r.id} className="tool">
            <summary><span className="tool-name">{r.author === 'User' ? 'You' : r.author}</span> <span className="clip">{r.reason}</span> <small>{when(r.createdAt)}</small></summary>
            <pre className="output">{r.content}</pre>
            <button onClick={() => write(r.content)}>Restore this version</button>
          </details>
        ))}
      </div>
    </section>
  );
}
