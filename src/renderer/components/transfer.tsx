import { useState } from 'react';
import type { ImportPreview, ImportResult } from '../../shared/api';
import { api } from '../client';
import { Dialog, useAction } from '../hooks';

/** Export (the agent or team being shown) and Import, for the library. Files are chosen and read in the main process. */
export function Transfer({ templateId, teamId, state }: {
  templateId: string | null; teamId: string | null;
  state: { templates: { id: string; name: string }[]; teams: { id: string; name: string; members: { name: string }[] }[] };
}) {
  const { busy, act } = useAction();
  const [exporting, setExporting] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [error, setError] = useState('');
  const [done, setDone] = useState<ImportResult | null>(null);
  const template = state.templates.find((t) => t.id === templateId);
  const team = state.teams.find((t) => t.id === teamId);
  const target = team ? { kind: 'team' as const, name: team.name, agents: team.members.map((m) => m.name) } : template ? { kind: 'agent' as const, name: template.name, agents: [template.name] } : null;

  const pick = () => act(async () => { setError(''); setDone(null); const p = await api.importPreview(); if (p) setPreview(p); });
  return (
    <div className="actions" role="group" aria-label="Export and import">
      <button disabled={busy || !target} onClick={() => { setSaved(null); setExporting(true); }}>Export…</button>
      <button disabled={busy} onClick={pick}>Import…</button>
      {done && <small role="status">{done.skipped ? 'Nothing imported.' : `Imported ${done.teams ? `starter pack ${done.name} (${done.agents} agents)` : `agent ${done.name}`}.`}</small>}
      {exporting && target && (
        <Dialog title={`Export ${target.kind === 'team' ? 'starter pack' : 'agent'} ${target.name}`} onClose={() => setExporting(false)}>
          <p>This saves a JSON file of {target.kind === 'team' ? `the starter pack "${target.name}" and its ${target.agents.length} agents (${target.agents.join(', ')})` : `the agent "${target.name}"`}.</p>
          <p>Included: name, description, system instructions, runtime, provider, model, time estimate, budget limits and permissions.</p>
          <p>Not included: API keys, memory, run history, project paths, extra read access, ids or anything else from your data folder.</p>
          {saved && <p role="status">Saved to {saved}</p>}
          <div className="actions">
            <button onClick={() => setExporting(false)}>{saved ? 'Close' : 'Cancel'}</button>
            {!saved && <button className="primary" disabled={busy} onClick={() => act(async () => {
              const r = target.kind === 'team' ? await api.exportTeam({ id: teamId!, confirm: true }) : await api.exportTemplate({ id: templateId!, confirm: true });
              if (r.saved) setSaved(r.path ?? 'the chosen file'); else setExporting(false);
            })}>Choose where to save…</button>}
          </div>
        </Dialog>
      )}
      {preview && <ImportDialog preview={preview} onClose={() => setPreview(null)} onDone={(r) => { setPreview(null); setDone(r); }} error={error} setError={setError} />}
    </div>
  );
}

function ImportDialog({ preview, onClose, onDone, error, setError }: {
  preview: ImportPreview; onClose: () => void; onDone: (r: ImportResult) => void; error: string; setError: (e: string) => void;
}) {
  const { busy, act } = useAction();
  const [name, setName] = useState(preview.clash ? preview.suggestedName : preview.name);
  const isTeam = preview.kind === 'team';
  const n = preview.items.length;
  const approvers = preview.items.filter((it) => it.permissions.modes.approve_requests === 'allow').map((it) => it.name);
  const commit = (action: 'import' | 'skip') => act(async () => {
    setError('');
    try { onDone(await api.importCommit({ token: preview.token, choice: { action, ...(action === 'import' ? { name: name.trim() } : {}) }, confirm: true })); }
    catch (e) { setError((e as Error).message); }
  });
  return (
    <Dialog title={isTeam ? `Import ${n} agent${n === 1 ? '' : 's'} and starter pack ${preview.name}?` : `Import agent ${preview.name}?`} onClose={onClose}>
      <p>Nothing is saved until you confirm. {isTeam ? 'The starter pack and its agents are new copies, not linked to your library.' : 'It is added to your library as a new agent.'} Nothing is overwritten and nothing is added to a project.</p>
      <ul>
        {preview.items.map((it, i) => (
          <li key={i}>
            <b>{it.name}</b>{(it.clones ?? 1) > 1 ? ` (${it.clones} clones)` : ''}: {it.runtime} / {it.provider} / {it.model}; system instructions {it.systemPromptLength} characters.
            <br />
            <small>
              Permissions: {Object.entries(it.permissions.modes).map(([k, v]) => `${k} ${v}`).join(', ') || 'none granted'}
              {it.permissions.commands.length ? `; allowed commands: ${it.permissions.commands.join(', ')}` : ''}
            </small>
          </li>
        ))}
      </ul>
      {approvers.length > 0 && <p className="warn" role="alert">Warning: {approvers.join(', ')} will be able to approve other agents' requests, according to the instructions that came with this file.</p>}
      <label>{isTeam ? 'Starter pack name' : 'Agent name'}
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      {preview.clash && <p>{isTeam ? 'A starter pack' : 'An agent'} named "{preview.name}" already exists. Rename the import or skip it.</p>}
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button disabled={busy} onClick={() => commit('skip')}>Skip</button>
        <button className="primary" disabled={busy || !name.trim()} onClick={() => commit('import')}>Import</button>
      </div>
    </Dialog>
  );
}
