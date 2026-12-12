import { useState } from 'react';
import type { AppState } from '../../shared/api';
import type { AgentInstance, StandaloneAgent } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction } from '../hooks';
import { STATUS } from '../labels';
import { Activity } from './activity';
import { Icon } from './icons';
import { MemoryTab } from './memory';
import { PermissionEditor } from './permissions';
import { ReadAccess } from './read-access';
import { StandaloneYoloSwitch } from './yolo';

/** The shared agent components take an AgentInstance; a standalone agent has no project, branch or worktree, so those stay empty. */
export function asInstance(s: StandaloneAgent): AgentInstance {
  return { id: s.id, projectId: '', templateId: s.templateId, name: s.name, status: s.status, worktreePath: '', gitDir: '', branch: '', overrides: s.overrides,
    templatePermissions: s.templatePermissions,
    // The standalone page does not use this; neutral values.
    templateConfig: { name: s.name, description: '', systemPrompt: '', runtime: '', provider: '', model: '', permissions: s.templatePermissions, budget: {}, expectedDurationMs: 0 } };
}

const folderText = (s: StandaloneAgent) => (s.folderKind === 'private' ? s.folderLabel : `Your folder: ${s.folderLabel}`);

/** The dialog behind the "+" in the sidebar. */
export function AddStandalone({ state, openLibrary, onClose, onAdded }: { state: AppState; openLibrary: () => void; onClose: () => void; onAdded: (a: StandaloneAgent) => void }) {
  const { templates } = state;
  // An empty library must not be a dead end: Blank agent is then the only choice.
  const [kind, setKind] = useState<'library' | 'blank'>(templates.length ? 'library' : 'blank');
  const [templateId, setTemplateId] = useState(templates[0]?.id ?? '');
  const [name, setName] = useState(templates[0]?.name ?? '');
  const [mode, setMode] = useState<'private' | 'existing'>('private');
  const { busy, act } = useAction();
  const blank = kind === 'blank';
  return (
    <Dialog title="Add standalone agent" onClose={onClose}>
      <form onSubmit={(e) => {
        e.preventDefault();
        // With "existing", the main process opens the folder picker. null = the user cancelled, so stay here.
        void act(async () => { const a = await api.standaloneAdd({ templateId: blank ? null : templateId, name: name.trim(), folderMode: mode }); if (a) onAdded(a); });
      }}>
        <p className="hint">Works on its own, outside any project. It has no branch to merge and no team.</p>
        <fieldset className="field">
          <legend>Start from</legend>
          <label className="check"><input type="radio" name="agent-kind" checked={!blank} disabled={!templates.length}
            onChange={() => { setKind('library'); setName(templates.find((t) => t.id === templateId)?.name ?? ''); }} /> From the library</label>
          <label className="check"><input type="radio" name="agent-kind" checked={blank} onChange={() => { setKind('blank'); setName(''); }} /> Blank agent</label>
          <small className="hint">{blank
            ? 'No role, instructions or memory, and nothing allowed until you allow it. It asks before every action.'
            : 'An agent from your library, with its instructions and permissions.'}</small>
          {!templates.length && <small className="hint">Your library is empty. <button type="button" className="link" onClick={openLibrary}>Open agent library</button></small>}
        </fieldset>
        {!blank && <label className="field"><span>Agent</span>
          <select value={templateId} onChange={(e) => { setTemplateId(e.target.value); setName(templates.find((t) => t.id === e.target.value)!.name); }}>
            {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </label>}
        <label className="field"><span>Name</span><input required value={name} onChange={(e) => setName(e.target.value)} /></label>
        <fieldset className="field">
          <legend>Folder</legend>
          <label className="check"><input type="radio" name="folder-mode" checked={mode === 'private'} onChange={() => setMode('private')} /> App-managed private folder</label>
          <label className="check"><input type="radio" name="folder-mode" checked={mode === 'existing'} onChange={() => setMode('existing')} /> Use an existing folder</label>
          <small className="hint">{mode === 'private' ? 'The app makes an empty folder for this agent.' : 'You pick the folder when you add. The agent can only write inside it.'}</small>
        </fieldset>
        <div className="actions"><button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy || !name.trim()}>{mode === 'existing' ? 'Choose folder…' : 'Add standalone agent'}</button></div>
      </form>
    </Dialog>
  );
}

export function StandaloneView({ agent, state, yolo, onDeleted }: { agent: StandaloneAgent; state: AppState; yolo: boolean; onDeleted: () => void }) {
  const [tab, setTab] = useState<'activity' | 'memory' | 'permissions'>('activity');
  const [deleting, setDeleting] = useState(false);
  const instance = asInstance(agent);
  const template = state.templates.find((t) => t.id === agent.templateId);
  return (
    <main className="split one">
      <section className="pane agent" aria-label={`Standalone agent ${agent.name}`}>
        <header>
          <div className="row"><h2 className="clip">{agent.name}</h2><span className="status" data-status={agent.status}>{STATUS[agent.status]}</span></div>
          <small className="clip" title={agent.folderLabel}>{folderText(agent)}{agent.blank ? ', Blank agent' : template && `, ${template.name} v${template.version}, ${template.model}`}</small>
          <div className="row">
            <StandaloneYoloSwitch agent={agent} on={yolo} />
            <button className="danger" disabled={agent.status !== 'idle'} onClick={() => setDeleting(true)}>Delete agent…</button>
          </div>
          <div className="tabs" role="tablist">
            {(['activity', 'memory', 'permissions'] as const).map((t) => (
              <button key={t} role="tab" aria-selected={t === tab} onClick={() => setTab(t)}><Icon name={t} />{t[0]!.toUpperCase() + t.slice(1)}</button>
            ))}
          </div>
        </header>
        {/* Stays mounted so a half-written task survives switching tabs. */}
        <div className="tab-body" hidden={tab !== 'activity'}>
          <Activity agent={instance} approvals={state.approvals.filter((a) => a.instanceId === agent.id)}
            overdue={state.overdue.filter((o) => o.instanceId === agent.id).map((o) => o.runId)} visible={tab === 'activity'} />
        </div>
      {tab === 'memory' && <MemoryTab agent={instance} />}
      {tab === 'permissions' && <StandalonePermissions agent={agent} />}
      </section>
      {deleting && <DeleteStandalone agent={agent} onClose={() => setDeleting(false)} onDeleted={onDeleted} />}
    </main>
  );
}

/** A standalone agent's grants: what the user changed for it, and its extra read access. It has no template to edit and no project. */
function StandalonePermissions({ agent }: { agent: StandaloneAgent }) {
  const base = agent.templatePermissions;
  const [draft, setDraft] = useState(agent.overrides);
  // "Always allow" can change these from outside; reload unless there are edits to lose.
  const [saved, setSaved] = useState(agent.overrides);
  const [loads, setLoads] = useState(0);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (!same(saved, agent.overrides)) {
    setSaved(agent.overrides);
    if (same(draft, saved)) { setDraft(agent.overrides); setLoads(loads + 1); }
  }
  const { busy, act } = useAction();
  const modes = { ...base.modes, ...draft.modes };
  return (
    <div className="scroll narrow">
      <p className="hint">Exceptions for this agent only. They take effect immediately, even while it works.</p>
      <ReadAccess agent={agent} mode={modes.read_extra ?? 'ask'} network={modes.network ?? 'ask'} />
      <PermissionEditor key={loads} value={draft} base={base} onChange={setDraft} />
      <div className="actions">
        <button className="primary" disabled={busy || same(draft, agent.overrides)} onClick={() => act(() => api.setOverrides(agent.id, draft))}>Save permissions</button>
      </div>
    </div>
  );
}

function DeleteStandalone({ agent, onClose, onDeleted }: { agent: StandaloneAgent; onClose: () => void; onDeleted: () => void }) {
  const { busy, act } = useAction();
  const go = (removeFolder: boolean) => act(async () => { await api.standaloneDelete({ id: agent.id, removeFolder }); onClose(); onDeleted(); });
  const managed = agent.folderKind === 'private';
  return (
    <Dialog title={managed ? `Delete ${agent.name}?` : `Forget ${agent.name}?`} onClose={onClose}>
      {managed ? <>
        <p>The agent's folder was made by the app. Keep it to look at the files later, or delete it with the agent.</p>
        <p className="hint">The agent is hidden; its past runs and logs are kept.</p>
        <div className="actions">
          <button onClick={onClose}>Cancel</button>
          <button disabled={busy} onClick={() => go(false)}>Keep folder</button>
          <button className="danger" disabled={busy} onClick={() => go(true)}>Delete folder</button>
        </div>
      </> : <>
        <p>This forgets the agent in friendship. The folder <code>{agent.folderLabel}</code> is yours and is never deleted.</p>
        <p className="hint">The agent is hidden; its past runs and logs are kept.</p>
        <div className="actions">
          <button onClick={onClose}>Cancel</button>
          <button className="danger" disabled={busy} onClick={() => go(false)}>Forget agent</button>
        </div>
      </>}
    </Dialog>
  );
}
