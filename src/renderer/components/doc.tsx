import { useState } from 'react';
import type { Project } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction, useLive } from '../hooks';
import { when } from '../labels';
import { Markdown } from './markdown';
import { ProjectDelete } from './project-delete';

export function Doc({ project }: { project: Project }) {
  const doc = useLive(project.id, () => api.getDoc(project.id));
  const file = useLive(project.id, () => api.docFileStatus(project.id));
  const [edit, setEdit] = useState<{ base: string; text: string } | null>(null);
  const [editing, setEditing] = useState(false);
  const [reason, setReason] = useState('');
  const [published, setPublished] = useState('');
  const [confirmPublish, setConfirmPublish] = useState(false);
  const { busy, act } = useAction();
  if (!doc) return <section className="pane" />;

  // With nothing unsaved, follow changes agents make.
  const base = edit?.base ?? doc.content;
  const text = edit?.text ?? doc.content;
  const changed = edit !== null && text !== base;
  const stale = changed && base !== doc.content;
  const write = (t: string) => { setPublished(''); setEditing(true); setEdit(t === base && base === doc.content ? null : { base, text: t }); };
  return (
    <section className="pane">
      <div className="scroll doc">
        <h2>Project</h2>
        <div className="row"><h3>Project doc</h3>
          <button disabled={busy || changed} onClick={() => setConfirmPublish(true)}>Commit to {project.defaultBranch} as .friendship/PROJECT.md</button>
        </div>
        {confirmPublish && (
          <Dialog title="Commit the project doc?" onClose={() => setConfirmPublish(false)}>
            <p>The whole project doc will be committed to <b>{project.defaultBranch}</b> as <code>.friendship/PROJECT.md</code>. It may contain text written by agents. Check it first:</p>
            <pre className="output" aria-label="Text to be committed">{doc.content}</pre>
            <div className="row">
              <button onClick={() => setConfirmPublish(false)}>Cancel</button>
              <button className="primary" disabled={busy} onClick={() => act(async () => { setConfirmPublish(false); setPublished(await api.publishDoc(project.id)); })}>Commit</button>
            </div>
          </Dialog>
        )}
        {file?.state === 'conflict' && (
          <div className="warn" role="alert">
            <p><b>File changed outside the app.</b> <code>.friendship/PROJECT.md</code> in your project folder no longer matches the doc, so the app wrote nothing. Choose which one to keep.</p>
            <details className="tool"><summary>Show the file</summary><pre className="output">{file.fileContent}</pre></details>
            <div className="row">
              <button disabled={busy || changed} onClick={() => act(async () => { await api.docFileResolve(project.id, 'file', file.fileHash); })}>Use file</button>
              <button disabled={busy} onClick={() => act(async () => { await api.docFileResolve(project.id, 'app'); })}>Keep app version</button>
            </div>
          </div>
        )}
        {file?.state === 'blocked' && <p className="warn">.friendship/PROJECT.md is not a plain file, so the app does not touch it.</p>}
        {file?.state === 'synced' && file.uncommitted && <p className="hint">The doc is also saved as <code>.friendship/PROJECT.md</code> in your project folder. It is not committed yet: commit it yourself, or use the button above.</p>}
        <p className="hint">Every agent is given this at the start of each task. {published && `Committed as ${published}.`}</p>
        {!editing ? <>
          <div className="row"><button onClick={() => setEditing(true)}>Edit</button></div>
          {doc.content.trim() ? <div className="doc-view" aria-label="Project doc"><Markdown text={doc.content} /></div> : <p className="hint">The doc is empty. Click Edit to write it.</p>}
        </> : <>
          <textarea className="mono" aria-label="Project doc" rows={22} value={text} onChange={(e) => write(e.target.value)} />
          {stale && <p className="warn">{doc.revisions[0]?.author ?? 'Someone'} changed the doc while you were editing. Copy anything you need, then load the latest version.</p>}
          <div className="row doc-actions">
            <input aria-label="Reason for the change" placeholder="Reason for the change (optional)" value={reason} onChange={(e) => setReason(e.target.value)} />
            {stale && <button onClick={() => setEdit(null)}>Load latest</button>}
            <button onClick={() => { setEdit(null); setReason(''); setEditing(false); }}>Cancel</button>
            <button className="primary" disabled={busy || !changed || stale}
              onClick={() => act(async () => { await api.saveDoc(project.id, base, text, reason); setEdit(null); setReason(''); setEditing(false); })}>Save doc</button>
          </div>
        </>}
        <h4>History</h4>
        {doc.revisions.length === 0 && <p className="hint">No changes yet.</p>}
        {doc.revisions.map((r) => (
          <details key={r.id} className="tool">
            <summary><span className="tool-name">{r.author === 'User' ? 'You' : r.author}</span> <span className="clip">{r.reason}</span> <small>{when(r.createdAt)}</small></summary>
            <pre className="output">{r.content}</pre>
            <button onClick={() => write(r.content)}>Restore this version</button>
          </details>
        ))}
        {/* Branch settings are per team (on the team page). The "Danger zone" (project delete) stays last. */}
        <ProjectDelete project={project} />
      </div>
    </section>
  );
}
