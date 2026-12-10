import { useEffect, useState } from 'react';
import type { AppState } from '../../shared/api';
import type { AgentInstance, Project } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction } from '../hooks';
import { STATUS } from '../labels';
import { Activity } from './activity';
import { Calls } from './calls';
import { PermissionEditor } from './permissions';

export function Dashboard({ project, state, focus, openLibrary }: { project: Project; state: AppState; focus?: string; openLibrary: () => void }) {
  const agents = state.agents.filter((a) => a.projectId === project.id);
  const [selected, setSelected] = useState<'calls' | string | undefined>(focus); // or an agent id
  const [adding, setAdding] = useState(false);
  const agent = selected === 'calls' ? undefined : agents.find((a) => a.id === selected) ?? agents[0];
  return (
    <main className="split">
      <section className="list">
        <h1 className="clip">{project.name}</h1>
        <small className="clip" title={project.repoPath}>{project.repoPath}</small>
        <div className="side-head">Agents</div>
        {agents.map((a) => (
          <button key={a.id} className="item" aria-current={a.id === agent?.id} onClick={() => setSelected(a.id)}>
            <span className="row"><b className="clip">{a.name}</b><Status agent={a} /></span>
            <small className="clip">{state.templates.find((t) => t.id === a.templateId)?.name}</small>
          </button>
        ))}
        <button className="nav quiet" onClick={() => setAdding(true)}>+ Add agent</button>
        <div className="side-head">Project</div>
        <button className="nav" aria-current={selected === 'calls'} onClick={() => setSelected('calls')}>Calls</button>
      </section>
      {selected === 'calls' ? <Calls project={project} /> : agent ? <AgentPane key={agent.id} agent={agent} project={project} state={state} /> : (
        <section className="pane empty">
          <h2>No agents yet</h2>
          <p>Add one from your library. It gets its own copy of the code on its own branch.</p>
          <button className="primary" onClick={() => setAdding(true)}>Add agent</button>
        </section>
      )}
      {adding && <AddAgent project={project} state={state} openLibrary={openLibrary} onClose={() => setAdding(false)}
        onAdded={(a) => { setSelected(a.id); setAdding(false); }} />}
    </main>
  );
}

function Status({ agent }: { agent: AgentInstance }) {
  return <span className="status" data-status={agent.status}>{STATUS[agent.status]}</span>;
}

function AddAgent(props: { project: Project; state: AppState; openLibrary: () => void; onClose: () => void; onAdded: (a: AgentInstance) => void }) {
  const { templates } = props.state;
  const [templateId, setTemplateId] = useState(templates[0]?.id ?? '');
  const [name, setName] = useState(templates[0]?.name ?? '');
  const { busy, act } = useAction();
  return (
    <Dialog title="Add agent" onClose={props.onClose}>
      {templates.length === 0 ? <>
        <p>Your library is empty. Create an agent there first.</p>
        <div className="actions"><button onClick={props.onClose}>Cancel</button><button className="primary" onClick={props.openLibrary}>Open agent library</button></div>
      </> : (
        <form onSubmit={(e) => { e.preventDefault(); void act(async () => props.onAdded(await api.addAgent(props.project.id, templateId, name))); }}>
          <label className="field"><span>Agent</span>
            <select value={templateId} onChange={(e) => { setTemplateId(e.target.value); setName(templates.find((t) => t.id === e.target.value)!.name); }}>
              {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>
          <label className="field"><span>Name in this project</span><input required value={name} onChange={(e) => setName(e.target.value)} /></label>
          <div className="actions"><button type="button" onClick={props.onClose}>Cancel</button><button className="primary" disabled={busy || !name.trim()}>Add agent</button></div>
        </form>
      )}
    </Dialog>
  );
}

function AgentPane({ agent, project, state }: { agent: AgentInstance; project: Project; state: AppState }) {
  const [tab, setTab] = useState<'activity' | 'changes' | 'permissions'>('activity');
  const template = state.templates.find((t) => t.id === agent.templateId);
  return (
    <section className="pane agent">
      <header>
        <div className="row"><h2 className="clip">{agent.name}</h2><Status agent={agent} /></div>
        <small className="clip"><code>{agent.branch}</code>{template && `, ${template.name} v${template.version}, ${template.model}`}</small>
        <div className="tabs" role="tablist">
          {(['activity', 'changes', 'permissions'] as const).map((t) => (
            <button key={t} role="tab" aria-selected={t === tab} onClick={() => setTab(t)}>{t[0]!.toUpperCase() + t.slice(1)}</button>
          ))}
        </div>
      </header>
      {/* Stays mounted so a half-written task survives switching tabs. */}
      <div className="tab-body" hidden={tab !== 'activity'}>
        <Activity agent={agent} approvals={state.approvals.filter((a) => a.instanceId === agent.id)} visible={tab === 'activity'} />
      </div>
      {tab === 'changes' && <Changes key={agent.status} agent={agent} project={project} />}
      {tab === 'permissions' && template && <AgentSettings agent={agent} base={template.permissions} />}
    </section>
  );
}

function Changes({ agent, project }: { agent: AgentInstance; project: Project }) {
  const [data, setData] = useState<{ diff: string; uncommitted: string } | null>(null);
  const { busy, act } = useAction();
  const load = () => act(async () => setData(await api.branchChanges(agent.id)));
  useEffect(() => { void load(); }, []);
  if (!data) return <div className="scroll"><p className="hint">{busy ? 'Loading…' : ''}</p></div>;
  return (
    <div className="scroll">
      <div className="row"><h3>Not committed</h3><button onClick={load} disabled={busy}>Refresh</button></div>
      {data.uncommitted ? <pre className="output">{data.uncommitted}</pre> : <p className="hint">Nothing.</p>}
      <h3>Committed, not yet in {project.defaultBranch}</h3>
      {data.diff ? <pre className="output diff">{data.diff.split('\n').map((line, i) => <span key={i} data-line={lineKind(line)}>{line + '\n'}</span>)}</pre> : <p className="hint">Nothing.</p>}
    </div>
  );
}
const lineKind = (l: string) =>
  /^(diff |index |\+\+\+ |--- |new file|deleted file)/.test(l) ? 'meta' : l.startsWith('@@') ? 'hunk' : l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : undefined;

function AgentSettings({ agent, base }: { agent: AgentInstance; base: AgentInstance['overrides'] }) {
  const [draft, setDraft] = useState(agent.overrides);
  // "Always allow" can change these from outside; reload unless there are edits to lose.
  const [saved, setSaved] = useState(agent.overrides);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const [loads, setLoads] = useState(0);
  if (!same(saved, agent.overrides)) {
    setSaved(agent.overrides);
    if (same(draft, saved)) { setDraft(agent.overrides); setLoads(loads + 1); }
  }
  const [confirming, setConfirming] = useState(false);
  const { busy, act } = useAction();
  return (
    <div className="scroll narrow">
      <p className="hint">Exceptions for this agent only. They take effect immediately, even while it works.</p>
      <PermissionEditor key={loads} value={draft} base={base} onChange={setDraft} />
      <div className="actions">
        <button className="primary" disabled={busy || same(draft, agent.overrides)} onClick={() => act(() => api.setOverrides(agent.id, draft))}>Save permissions</button>
      </div>
      <h3>Remove from project</h3>
      <p className="hint">Deletes this agent's working copy. Its branch is kept.</p>
      <button className="danger" disabled={agent.status !== 'idle'} onClick={() => setConfirming(true)}>Remove agent…</button>
      {confirming && <RemoveAgent agent={agent} onClose={() => setConfirming(false)} />}
    </div>
  );
}

function RemoveAgent({ agent, onClose }: { agent: AgentInstance; onClose: () => void }) {
  const { busy, act } = useAction();
  const [uncommitted, setUncommitted] = useState<string | null>(null);
  useEffect(() => { void act(async () => setUncommitted((await api.branchChanges(agent.id)).uncommitted)); }, []);
  return (
    <Dialog title={`Remove ${agent.name}?`} onClose={onClose}>
      <p>Its branch <code>{agent.branch}</code> is kept.</p>
      {uncommitted && <><p className="warn">These uncommitted changes will be lost:</p><pre className="output">{uncommitted}</pre></>}
      <div className="actions">
        <button onClick={onClose}>Cancel</button>
        <button className="danger" disabled={busy || uncommitted === null}
          onClick={() => act(async () => { await api.deleteAgent(agent.id, uncommitted !== ''); onClose(); })}>
          {uncommitted ? 'Discard changes and remove' : 'Remove agent'}
        </button>
      </div>
    </Dialog>
  );
}
