import { useEffect, useState } from 'react';
import type { AppState } from '../../shared/api';
import type { AgentTemplate, Team, TemplateConfig } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction } from '../hooks';
import { ConfigFields, useConfigFields } from './config-fields';
import { blank, type Setup } from './library';

type Member = TemplateConfig & { id: string | null; clones?: number };
// Same rule as isValidCloneCount in core/clones.ts (the window cannot import core): a whole number, 1 to 1000.
const validClones = (n: number) => Number.isInteger(n) && n >= 1 && n <= 1000;
interface Row { key: number; member: Member }

// A member is its own copy of an agent's setup. Copying never links it back to the library.
const copyOf = ({ id: _id, version: _version, ...config }: AgentTemplate): TemplateConfig => structuredClone(config);
const freeName = (base: string, taken: string[]) => {
  const used = new Set(taken.map((t) => t.toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) if (!used.has(`${base} ${n}`.toLowerCase())) return `${base} ${n}`;
};

export function TeamForm({ team, state, setup, onSaved, onDeleted }: { team?: Team; state: AppState; setup: Setup; onSaved: (id: string) => void; onDeleted: () => void }) {
  const [name, setName] = useState(team?.name ?? '');
  const [rows, setRows] = useState<Row[]>(() => (team?.members ?? []).map((m, key) => ({ key, member: m })));
  const [initial] = useState(() => JSON.stringify(rows.map((r) => r.member)));
  const [nextKey, setNextKey] = useState(1000);
  const [open, setOpen] = useState<number | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [pick, setPick] = useState('');
  const [confirmDup, setConfirmDup] = useState(false);
  const { busy, act } = useAction();
  const duplicateTeam = (t: Team) => void act(async () => onSaved((await api.duplicateTeam(t.id)).id));
  const { templates } = state;
  const members = rows.map((r) => r.member);
  const dirty = !team || name !== team.name || JSON.stringify(members) !== initial;
  const lower = members.map((m) => m.name.trim().toLowerCase());
  const duplicate = lower.some((n, i) => lower.indexOf(n) !== i);
  const [noToolIds, setNoToolIds] = useState<Record<number, boolean>>({});
  const [cloneText, setCloneText] = useState<Record<number, string>>({});
  const badClones = (r: Row) => cloneText[r.key] !== undefined && !(cloneText[r.key]!.trim() !== '' && validClones(Number(cloneText[r.key])));
  const blocked = rows.some((r) => !r.member.name.trim() || noToolIds[r.key] || badClones(r));
  const chosen = templates.find((t) => t.id === pick) ?? templates[0];
  const add = () => {
    if (!chosen) return;
    const member = { ...copyOf(chosen), id: null, name: freeName(chosen.name, members.map((m) => m.name)) };
    setRows([...rows, { key: nextKey, member }]);
    setOpen(nextKey);
    setNextKey(nextKey + 1);
  };
  // A fresh member that is not in the library; nothing is granted.
  const create = () => {
    const member = { ...structuredClone(blank), id: null, expectedDurationMs: setup.view.settings.expectedDurationMin * 60_000 };
    setRows([...rows, { key: nextKey, member }]);
    setOpen(nextKey);
    setNextKey(nextKey + 1);
  };
  const copy = (projectId: string) => {
    const copies: Member[] = [];
    for (const a of state.agents.filter((x) => x.projectId === projectId)) {
      const c = structuredClone(a.templateConfig);
      // The agent's effective settings: its overrides on top of the template's.
      c.permissions = {
        modes: { ...c.permissions.modes, ...a.overrides.modes },
        commands: [...new Set([...c.permissions.commands, ...a.overrides.commands])],
      };
      copies.push({ ...c, id: null, name: freeName(a.name, copies.map((m) => m.name)) });
    }
    setRows(copies.map((member, i) => ({ key: nextKey + i, member })));
    setNextKey(nextKey + copies.length);
    setOpen(null);
    if (!name) setName(state.projects.find((p) => p.id === projectId)?.name ?? '');
  };
  const [replacing, setReplacing] = useState<string | null>(null);
  const projects = state.projects.filter((p) => state.agents.some((a) => a.projectId === p.id));
  return <>
    <form className="pane form" onSubmit={(e) => { e.preventDefault(); void act(async () => onSaved((await api.saveTeam(team?.id ?? null, name, members)).id)); }}>
      <header className="row"><h2>{team ? team.name : 'New starter pack'}</h2></header>
      <div className="team">
        <p className="hint">A set of agents you can add to a project all at once. Each is its own copy, so changing it here never changes the library.</p>
        <label className="field"><span>Starter pack title</span><input required value={name} onChange={(e) => setName(e.target.value)} /></label>
        {projects.length > 0 && (
          <label className="field"><span>Copy the agents from a project</span>
            <select value="" onChange={(e) => { const id = e.target.value; if (!id) return; if (rows.length) setReplacing(id); else copy(id); }}>
              <option value="">Choose a project</option>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
        )}
        <h3>Agents</h3>
        {rows.length === 0 && <p className="hint">None yet.</p>}
        {rows.map((r) => {
          const set = (patch: Partial<Member>) => setRows((all) => all.map((x) => (x.key === r.key ? { ...x, member: { ...x.member, ...patch } } : x)));
          const isOpen = open === r.key;
          return (
            <div key={r.key} className="member-card" role="group" aria-label={`Member ${r.member.name}`}>
              <div className="member">
                <b className="clip">{r.member.name || 'Unnamed'}</b>
                <small className="clip">{r.member.runtime} · {r.member.model}</small>
                <button type="button" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : r.key)}>{isOpen ? 'Done' : 'Edit'}</button>
                <button type="button" className="danger" onClick={() => setRows((all) => all.filter((x) => x.key !== r.key))}>Remove</button>
              </div>
              <label className="field"><span>Number of clones</span>
                <input type="number" min={1} max={1000} step={1} value={cloneText[r.key] ?? String(r.member.clones ?? 1)} onChange={(e) => {
                  const text = e.target.value;
                  setCloneText((m) => ({ ...m, [r.key]: text }));
                  const n = Number(text);
                  set({ clones: text.trim() !== '' && validClones(n) ? n : undefined });
                }} />
              </label>
              {badClones(r) && <p className="hint" role="alert">The number of clones must be a whole number from 1 to 1000.</p>}
              <ToolCheck form={r.member} setup={setup} onNoTools={(v) => setNoToolIds((m) => (!!m[r.key] === v ? m : { ...m, [r.key]: v }))} />
              {!isOpen && noToolIds[r.key] && <p className="hint" role="alert">This model does not support tools, so it cannot run on the Built-in runtime. Edit the agent to change it.</p>}
              {isOpen && <MemberFields form={r.member} set={set} setup={setup} />}
            </div>
          );
        })}
        <div className="member">
          <select aria-label="Template to add" value={chosen?.id ?? ''} onChange={(e) => setPick(e.target.value)}>
            {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          <button type="button" disabled={!templates.length} onClick={add}>Add an agent</button>
          <button type="button" onClick={create}>Create a new agent</button>
        </div>
        {duplicate && <p className="hint" role="alert">Two agents in a starter pack cannot have the same name.</p>}
      </div>
      <div style={{ flex: 1 }} />
      <footer className="row">
        <small>{team ? 'Projects that already have these agents are not changed.' : ''}</small>
        <span className="links">
          {team && <button type="button" aria-label={`Duplicate starter pack ${team.name}`} disabled={busy} onClick={() => (dirty ? setConfirmDup(true) : duplicateTeam(team))}>Duplicate</button>}
          {team && <button type="button" className="danger" onClick={() => setDeleting(true)}>Delete starter pack…</button>}
          <button className="primary" disabled={busy || !dirty || !name.trim() || !rows.length || duplicate || blocked}>{team ? 'Save starter pack' : 'Create starter pack'}</button>
        </span>
      </footer>
    </form>
    {replacing && (
      <Dialog title="Replace the agents in this starter pack?" onClose={() => setReplacing(null)}>
        <p>This removes the {rows.length === 1 ? 'agent' : `${rows.length} agents`} listed here, including any changes to them, and copies the agents from {state.projects.find((p) => p.id === replacing)?.name}. Nothing is saved until you save the starter pack.</p>
        <div className="actions">
          <button onClick={() => setReplacing(null)}>Cancel</button>
          <button className="danger" onClick={() => { copy(replacing); setReplacing(null); }}>Replace agents</button>
        </div>
      </Dialog>
    )}
    {confirmDup && team && (
      <Dialog title="Discard your unsaved changes?" onClose={() => setConfirmDup(false)}>
        <p>Duplicating copies the saved {team.name}, not your edits. Your unsaved changes will be lost.</p>
        <div className="actions">
          <button type="button" onClick={() => setConfirmDup(false)}>Cancel</button>
          <button type="button" className="danger" disabled={busy} onClick={() => { setConfirmDup(false); duplicateTeam(team); }}>Discard and duplicate</button>
        </div>
      </Dialog>
    )}
    {deleting && team && (
      <Dialog title={`Delete ${team.name}?`} onClose={() => setDeleting(false)}>
        <p>This removes the starter pack and its {team.members.length === 1 ? 'one agent setting' : `${team.members.length} agent settings`} from your starter packs list. It cannot be undone.</p>
        <p>Agents already added to projects from this starter pack are independent copies: they are not deleted or changed, and neither are the agents in your library. The app does not record which projects got copies, so they cannot be counted. Past tasks and their costs are kept.</p>
        <div className="actions">
          <button onClick={() => setDeleting(false)}>Cancel</button>
          <button className="danger" disabled={busy} onClick={() => act(async () => { await api.deleteTeam(team.id); onDeleted(); })}>Delete starter pack</button>
        </div>
      </Dialog>
    )}
  </>;
}

// Runs the same tool-support check as the agent editor for every member, open or not.
function ToolCheck({ form, setup, onNoTools }: { form: Member; setup: Setup; onNoTools: (v: boolean) => void }) {
  const { noTools, checking } = useConfigFields(form, setup);
  const block = !!noTools || !!checking;
  useEffect(() => { onNoTools(block); }, [block]); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

function MemberFields({ form, set, setup }: { form: Member; set: (patch: Partial<TemplateConfig>) => void; setup: Setup }) {
  const { noTools } = useConfigFields(form, setup);
  return <>
    <ConfigFields form={form} set={set} setup={setup} />
    {noTools && <p className="hint" role="alert">This model does not support tools, so it cannot run on the Built-in runtime.</p>}
  </>;
}
