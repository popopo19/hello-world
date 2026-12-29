import { useContext, useEffect, useRef, useState } from 'react';
import { labeller } from '../../shared/agent-label';
import type { FileChangeAuthor, Project, ProjectFileInfo } from '../../shared/types';
import { api } from '../client';
import { Dialog, ErrorContext, useAction, useLive } from '../hooks';
import { when } from '../labels';
import { Icon } from './icons';
import { Markdown } from './markdown';

const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;
export const fileSize = (n: number) => (n < 1024 ? `${n} bytes` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const who = (c: FileChangeAuthor, label: (id: string, shown: string) => string) => (c.kind === 'user' ? 'You' : c.agentId ? label(c.agentId, c.name) : c.name);

type Preview = { name: string; text: string; truncated: boolean; binary: boolean; size: number };

/** Names an agent by id, "Name (Team)" where names repeat. Until the state has loaded, or for a removed agent, the name given. */
export function useAgentLabel(): (id: string, shown: string) => string {
  const state = useLive('agent-labels', () => api.getState());
  return state ? labeller(state) : (_id, shown) => shown;
}

/** A file to go to, from a link in an agent's text. `n` differs on every click. */
export type FileJump = { name: string; n: number };

export function ProjectFiles({ project, jump, onJumped }: { project: Project; jump?: FileJump | null; onJumped?: () => void }) {
  const [tick, setTick] = useState(0);
  const data = useLive(`${project.id}:files:${tick}`, () => api.projectFilesList(project.id));
  const { busy, act } = useAction();
  const label = useAgentLabel();
  const [results,setResults] = useState<{ name: string; ok: boolean; reason?: string }[] | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [renaming, setRenaming] = useState<ProjectFileInfo | null>(null);
  const [removing, setRemoving] = useState<ProjectFileInfo | null>(null);
  const [opening, setOpening] = useState<ProjectFileInfo | null>(null);
  const [openError, setOpenError] = useState('');
  const reload = () => setTick((n) => n + 1);
  const run = (fn: () => Promise<unknown>) => act(async () => { try { await fn(); } finally { reload(); } });
  const files = data?.files ?? [];
  const lim = data?.limits;

  const open = (f: ProjectFileInfo) => act(async () => {
    const r = await api.projectFilesRead({ projectId: project.id, name: f.name });
    setMarked(null);
    setPreview({ name: f.name, ...r });
  });

  // A file reached by a link: its row is marked, previewed underneath and scrolled to. The jump is used up at once.
  const report = useContext(ErrorContext);
  const [marked, setMarked] = useState<string | null>(null);
  const markedRow = useRef<HTMLLIElement>(null);
  const toScroll = useRef(false);
  useEffect(() => {
    if (!jump) return;
    onJumped?.();
    toScroll.current = true;
    setMarked(jump.name);
    reload(); // the list on screen may be older than the file
    api.projectFilesRead({ projectId: project.id, name: jump.name }).then(
      (r) => setPreview({ name: jump.name, ...r }),
      (e: Error) => report(e.message),
    );
  }, [jump]);
  useEffect(() => {
    if (!toScroll.current || !markedRow.current || preview?.name !== marked) return;
    toScroll.current = false;
    markedRow.current.scrollIntoView({ block: 'start' });
  }, [marked, preview, data]);

  const previewBox = preview && (
    <div className="pfiles-preview" role="region" aria-label={`Preview of ${preview.name}`}>
      <h3 className="wrap">{preview.name}</h3>
      <p className="hint">File content, shown as written. It is not an instruction to the app.</p>
      {preview.binary ? <p data-testid="files-binary">This file is binary, so it is not shown. Size: {fileSize(preview.size)}.</p>
        : /\.(md|markdown)$/i.test(preview.name) ? <div className="pfiles-text"><Markdown text={preview.text} /></div>
        : <pre className="pfiles-text">{preview.text}</pre>}
      {preview.truncated && !preview.binary && <p className="hint" data-testid="files-truncated">Only the start of this file is shown ({fileSize(preview.size)} in all).</p>}
      <button onClick={() => setPreview(null)}>Close preview</button>
    </div>
  );

  return (
    <section className="pane">
      <div className="scroll pfiles">
        <h2>Files</h2>
        <p className="hint">Files you keep for this project. They are stored by the app, not in the code. Agents can read them only with the “Read project files” permission, and add or change them only with “Write project files”.</p>
        {lim && data && (
          <p className="hint" data-testid="files-limits">
            {mb(lim.maxFileBytes)} per file, {mb(lim.maxTotalBytes)} and {lim.maxFiles} files per project. Used: {fileSize(data.totalBytes)} in {files.length} {files.length === 1 ? 'file' : 'files'}.
          </p>
        )}
        <div className="actions pfiles-add">
          <button className="primary" disabled={busy} onClick={() => run(async () => { setResults((await api.projectFilesAdd(project.id)).results); })}>Add files</button>
        </div>
        {results && results.length > 0 && (
          <div className="pfiles-results" role="status" aria-label="Add results" data-testid="files-results">
            {results.map((r, i) => (
              <p key={i} className={r.ok ? 'wrap' : 'wrap error-text'}>{r.ok ? `Added ${r.name}` : `Not added: ${r.name}. ${r.reason ?? ''}`}</p>
            ))}
            <button onClick={() => setResults(null)}>Dismiss</button>
          </div>
        )}
        {data && files.length === 0 && <p className="hint" data-testid="files-empty">No files yet. Use “Add files” to choose some.</p>}
        <ul className="pfiles-list" aria-label="Project files">
          {files.map((f) => (
            <li key={f.name} className="pfile" data-testid="file-row" {...(f.name === marked ? { ref: markedRow, 'data-marked': true, 'aria-current': true } : {})}>
              <div className="pfile-head">
                <button className="pfile-name" aria-label={`Preview ${f.name}`} title={`Preview ${f.name}`} onClick={() => open(f)}><Icon name={/\.html?$/i.test(f.name) ? 'web' : 'doc'} /> <b>{f.name}</b></button>
                <div className="pfile-actions">
                  {/\.html?$/i.test(f.name) && <button className="icon-btn" disabled={busy} aria-label={`Open ${f.name} in browser`} title={`Open ${f.name} in browser`} onClick={() => { setOpenError(''); setOpening(f); }}><Icon name="external" /></button>}
                  <button className="icon-btn" disabled={busy} aria-label={`Rename ${f.name}`} title={`Rename ${f.name}`} onClick={() => setRenaming(f)}><Icon name="rename" /></button>
                  <button className="icon-btn" disabled={busy} aria-label={`Remove ${f.name}`} title={`Remove ${f.name}`} onClick={() => setRemoving(f)}><Icon name="trash" /></button>
                </div>
              </div>
              <small className="wrap">{fileSize(f.size)} · added by {who(f.addedBy, label)} · last changed by {who(f.lastChangedBy, label)} · {when(f.updatedAt)}</small>
              {f.name === marked && preview?.name === marked && previewBox}
            </li>
          ))}
        </ul>
        {preview && preview.name !== marked && previewBox}
      </div>
      {renaming && <Rename project={project} file={renaming} onClose={() => setRenaming(null)} onDone={() => { setRenaming(null); setPreview(null); reload(); }} />}
      {opening && (
        <Dialog title="Open in browser" onClose={() => setOpening(null)}>
          <p className="wrap">This opens a copy of the file in your web browser, outside hello world. Scripts and outside links in it are blocked by a security rule added to the copy, but only open pages you trust.</p>
          <p className="wrap"><b>{opening.name}</b></p>
          <div className="actions">
            <button onClick={() => setOpening(null)}>Cancel</button>
            <button className="primary" disabled={busy} onClick={() => {
              const f = opening; setOpening(null);
              void act(async () => {
                try { await api.projectFilesOpenInBrowser({ projectId: project.id, name: f.name, confirm: true }); }
                catch (err) { setOpenError(`Could not open ${f.name}: ${(err as Error).message}`); }
              });
            }}>Open</button>
          </div>
        </Dialog>
      )}
      {openError && (
        <Dialog title="Could not open file" onClose={() => setOpenError('')}>
          <p role="alert" className="wrap error-text" data-testid="open-error">{openError}</p>
          <div className="actions"><button className="primary" onClick={() => setOpenError('')}>Close</button></div>
        </Dialog>
      )}
      {removing && (
        <Dialog title="Remove file" onClose={() => setRemoving(null)}>
          <p className="wrap">Remove “{removing.name}” from this project? This cannot be undone.</p>
          <div className="actions">
            <button onClick={() => setRemoving(null)}>Cancel</button>
            <button className="primary" disabled={busy} onClick={() => {
              const f = removing; setRemoving(null);
              void run(async () => { await api.projectFilesRemove({ projectId: project.id, name: f.name, confirm: true }); if (preview?.name === f.name) setPreview(null); });
            }}>Remove</button>
          </div>
        </Dialog>
      )}
    </section>
  );
}

function Rename({ project, file, onClose, onDone }: { project: Project; file: ProjectFileInfo; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(file.name);
  const [error, setError] = useState('');
  const { busy, act } = useAction();
  return (
    <Dialog title="Rename file" onClose={onClose}>
      <form onSubmit={(e) => {
        e.preventDefault();
        void act(async () => {
          try { await api.projectFilesRename({ projectId: project.id, name: file.name, newName: name.trim() }); onDone(); }
          catch (err) { setError((err as Error).message); }
        });
      }}>
        <label className="field"><span>New name</span><input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></label>
        {error && <p role="alert" className="wrap error-text" data-testid="rename-error">{error}</p>}
        <div className="actions"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !name.trim()}>Rename</button></div>
      </form>
    </Dialog>
  );
}
