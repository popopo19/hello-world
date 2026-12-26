import { useEffect, useState } from 'react';
import type { AppState } from '../../shared/api';
import type { AgentInstance, StandaloneAgent } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction, useLive } from '../hooks';
import { columnText, shownStatus, statusTitle } from '../labels';
import { StatusLabel } from './status-label';
import { Activity } from './activity';
import { AgentIdentityTab } from './agent-identity';
import { AgentUsageBar } from './agent-usage';
import { Icon } from './icons';
import { MemoryTab } from './memory';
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
    <Dialog title="New standalone agent" onClose={onClose}>
      <form onSubmit={(e) => {
        e.preventDefault();
        // With "existing", the main process opens the folder picker. null = the user cancelled, so stay here.
        void act(async () => { const a = await api.standaloneAdd({ templateId: blank ? null : templateId, name: name.trim(), folderMode: mode }); if (a) onAdded(a); });
      }}>
        <fieldset className="field">
          <legend>Start from</legend>
          <label className="check"><input type="radio" name="agent-kind" checked={!blank} disabled={!templates.length}
            onChange={() => { setKind('library'); setName(templates.find((t) => t.id === templateId)?.name ?? ''); }} /> From the library</label>
          <label className="check"><input type="radio" name="agent-kind" checked={blank} onChange={() => { setKind('blank'); setName(''); }} /> Blank agent</label>
          <small>{blank
            ? 'No role, instructions or memory, and nothing allowed until you allow it. It asks before every action.'
            : 'An agent from your library, with its instructions and permissions.'}</small>
          {!templates.length && <small>Your library is empty. <button type="button" className="link" onClick={openLibrary}>Open agent library</button></small>}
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
          <small>{mode === 'private' ? 'The app makes an empty folder for this agent.' : 'You choose the folder after you click Create agent. The agent can only write inside it.'}</small>
        </fieldset>
        <div className="actions">
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy || !name.trim()}>Create agent</button>
        </div>
      </form>
    </Dialog>
  );
}

export function StandaloneView({ agent, state, yolo, onDeleted }: { agent: StandaloneAgent; state: AppState; yolo: boolean; onDeleted: () => void }) {
  const [tab, setTab] = useState<'activity' | 'memory' | 'identity'>('activity');
  const [deleting, setDeleting] = useState(false);
  const instance = asInstance(agent);
  return (
    <main className="split one">
      <section className="pane agent" aria-label={`Standalone agent ${agent.name}`}>
        <header>
          <div className="agent-head">
            <div className="row"><h2 className="clip">{agent.name}</h2><StatusLabel status={shownStatus(agent)} text={columnText(agent)} title={statusTitle(agent)} full /></div>
            <AgentUsageBar agentId={agent.id} status={agent.status} />
          </div>
          <small className="clip" title={agent.folderLabel}>{folderText(agent)}{agent.blank ? ', Blank agent' : ''}</small>
          <div className="row">
            <StandaloneYoloSwitch agent={agent} on={yolo} />
            <button className="danger" disabled={agent.status !== 'idle'} onClick={() => setDeleting(true)}>Delete agent…</button>
          </div>
          <div className="tabs" role="tablist">
            {(['activity', 'memory', 'identity'] as const).map((t) => (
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
      {tab === 'identity' && <AgentIdentityTab agentId={agent.id} status={agent.status} footer={<ProjectLinks agentId={agent.id} projects={state.projects} />} />}
      </section>
      {deleting && <DeleteStandalone agent={agent} onClose={() => setDeleting(false)} onDeleted={onDeleted} />}
    </main>
  );
}

/** Which projects this agent and their agents may message each other in. None until the user ticks one. */
function ProjectLinks({ agentId, projects }: { agentId: string; projects: AppState['projects'] }) {
  // The agent may have just been removed while this was still showing: that is not an error worth a message.
  const stored = useLive(`standalone-links:${agentId}`, () => api.standaloneLinks(agentId).catch(() => [] as string[]));
  const [linked, setLinked] = useState<string[] | null>(null);
  useEffect(() => setLinked(stored), [stored]);
  const { act } = useAction();
  // The box changes at once, and goes back if saving fails. act ignores clicks while a save is under way.
  const toggle = (id: string, on: boolean) => act(async () => {
    const before = linked ?? [];
    const next = on ? [...before, id] : before.filter((p) => p !== id);
    setLinked(next);
    try { setLinked(await api.standaloneSetLinks(agentId, next)); } catch (e) { setLinked(before); throw e; }
  });
  return (
    <section className="read-access" aria-label="Connected projects">
      <h3>Connected projects</h3>
      <p className="hint">This agent and the agents of a connected project can message each other and give each other tasks. Text only: no files or branches. You are asked before each call.</p>
      {projects.length === 0 ? <p className="hint">No projects yet.</p> : (
        <fieldset className="field" aria-label="Projects" disabled={!linked}>
          {projects.map((p) => <label key={p.id} className="check"><input type="checkbox" checked={!!linked?.includes(p.id)} onChange={(e) => void toggle(p.id, e.target.checked)} /> {p.name}</label>)}
        </fieldset>
      )}
    </section>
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
        <p>This forgets the agent in hello world. The folder <code>{agent.folderLabel}</code> is yours and is never deleted.</p>
        <p className="hint">The agent is hidden; its past runs and logs are kept.</p>
        <div className="actions">
          <button onClick={onClose}>Cancel</button>
          <button className="danger" disabled={busy} onClick={() => go(false)}>Forget agent</button>
        </div>
      </>}
    </Dialog>
  );
}
