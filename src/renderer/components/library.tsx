import { useEffect, useState } from 'react';
import type { AppState } from '../../shared/api';
import type { AgentTemplate, RuntimeInfo, SettingsView, TemplateConfig, TemplateVersion } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction, useOnce } from '../hooks';
import { TeamForm } from './team';
import { Transfer } from './transfer';
import { ConfigFields, useConfigFields } from './config-fields';

export interface Setup { runtimes: RuntimeInfo[]; view: SettingsView }
export const loadSetup = async (): Promise<Setup> => ({ runtimes: await api.runtimes(), view: await api.getSettings() });

export const blank: TemplateConfig = {
  name: '', description: '', systemPrompt: '', runtime: 'claude-code', provider: 'anthropic', model: 'sonnet',
  permissions: { modes: {}, commands: [] }, budget: {}, expectedDurationMs: 10 * 60_000,
};
const configOf = ({ id: _id, version: _version, ...config }: AgentTemplate): TemplateConfig => config;

export function Library({ state }: { state: AppState }) {
  const { templates } = state;
  const [selected, setSelected] = useState<string | null>(templates[0]?.id ?? null); // null = a new one
  // A team's id, or null for a new one, when a team is shown instead.
  const [teamId, setTeamId] = useState<string | null | undefined>(undefined);
  const team = state.teams.find((t) => t.id === teamId);
  const pick = (id: string | null) => { setTeamId(undefined); setSelected(id); };
  // Falls back to the first one when the selected one has been deleted.
  const template = selected === null ? undefined : templates.find((t) => t.id === selected) ?? templates[0];
  const [deleting, setDeleting] = useState<AgentTemplate | null>(null);
  const setup = useOnce(loadSetup);
  return (
    <main className="split">
      <section className="list">
        <h1>Agent library</h1>
        <Transfer state={state} templateId={teamId === undefined ? template?.id ?? null : null} teamId={teamId ?? null} />
        {templates.map((t) => (
          <button key={t.id} className="item" aria-current={teamId === undefined && t.id === template?.id} onClick={() => pick(t.id)}>
            <span className="row"><b className="clip">{t.name}</b><small>v{t.version}</small></span>
            <small className="clip">{t.description}</small>
          </button>
        ))}
        <button className="nav quiet" aria-current={teamId === undefined && !template} onClick={() => pick(null)}>+ New agent</button>
        <div className="side-head">Starter packs</div>
        {state.teams.map((t) => (
          <button key={t.id} className="item" aria-current={t.id === teamId} onClick={() => setTeamId(t.id)}>
            <b className="clip">{t.name}</b>
            <small className="clip">{t.members.map((m) => m.name).join(', ')}</small>
          </button>
        ))}
        <button className="nav quiet" aria-current={teamId === null} onClick={() => setTeamId(null)}>+ New starter pack</button>
      </section>
      {/* Keyed by version too, so saving reloads the form from what was stored. */}
      {teamId !== undefined
        ? setup && <TeamForm key={team ? JSON.stringify(team) : 'new'} team={team} state={state} setup={setup} onSaved={setTeamId} onDeleted={() => setTeamId(undefined)} />
        : setup && <TemplateForm key={template ? `${template.id}:${template.version}` : 'new'} template={template} setup={setup} onSaved={pick} onDelete={setDeleting} />}
      {deleting && <DeleteTemplate template={deleting} state={state} onClose={() => setDeleting(null)} />}
    </main>
  );
}

function DeleteTemplate({ template, state, onClose }: { template: AgentTemplate; state: AppState; onClose: () => void }) {
  const { busy, act } = useAction();
  // Counted fresh each time the dialog opens; `state` changing (any change event) refreshes it too.
  const [usage, setUsage] = useState<{ agents: number; using: string[]; unknownOrigin: number } | null>(null);
  useEffect(() => { void api.templateUsage(template.id).then(setUsage, () => setUsage(null)); }, [template.id, state]);
  if (!usage) return <Dialog title={`Delete ${template.name}?`} onClose={onClose}><p>Counting the agents made from it…</p></Dialog>;
  if (usage.using.length) {
    return (
      <Dialog title={`${template.name} is in use`} onClose={onClose}>
        <p>These agents use it directly, so it cannot be deleted. Remove them from their projects first, on the agent's Identity tab:</p>
        <ul>{usage.using.map((u) => <li key={u}>{u}</li>)}</ul>
        <div className="actions"><button className="primary" onClick={onClose}>OK</button></div>
      </Dialog>
    );
  }
  const n = usage.agents;
  return (
    <Dialog title={`Delete ${template.name}?`} onClose={onClose}>
      <p>This deletes all its versions from your library and cannot be undone.</p>
      <p>
        {n === 0 ? 'No project or standalone agents are recorded as made from it.' : `${n} project or standalone agent${n === 1 ? ' was' : 's were'} made from it.`}
        {usage.unknownOrigin > 0 && ' Some older agents may not be counted, because the app did not record where they came from.'}
        {' '}Starter packs that include agents copied from it are not counted either.
      </p>
      <p>Those agents and starter pack members are independent copies. They are not deleted or changed, but “Reset to template” will be disabled for them and their origin will say the library agent was deleted. Past tasks and their costs are kept.</p>
      <div className="actions">
        <button onClick={onClose}>Cancel</button>
        <button className="danger" disabled={busy} onClick={() => act(async () => { await api.deleteTemplate(template.id); onClose(); })}>Delete agent</button>
      </div>
    </Dialog>
  );
}

function TemplateForm({ template, setup, onSaved, onDelete }: {
  template?: AgentTemplate; setup: Setup; onSaved: (id: string) => void; onDelete: (t: AgentTemplate) => void;
}) {
  const { view } = setup;
  const initial = template ? configOf(template) : { ...blank, expectedDurationMs: view.settings.expectedDurationMin * 60_000 };
  const [form, setForm] = useState(initial);
  const [versions, setVersions] = useState<TemplateVersion[]>([]);
  const [loaded, setLoaded] = useState(0); // remounts the permission editor when a version is loaded
  const { busy, act } = useAction();
  const set = (patch: Partial<TemplateConfig>) => setForm((f) => ({ ...f, ...patch }));
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);

  const { noTools, checking } = useConfigFields(form, setup);
  const [confirmDup, setConfirmDup] = useState(false);
  const duplicate = (t: AgentTemplate) => void act(async () => onSaved((await api.duplicateTemplate(t.id)).id));

  useEffect(() => { if (template) void api.templateVersions(template.id).then(setVersions, () => {}); }, [template?.id]);

  return (
    <form className="pane form" onSubmit={(e) => {
      e.preventDefault();
      void act(async () => onSaved((template ? await api.updateTemplate(template.id, form) : await api.createTemplate(form)).id));
    }}>
      <header className="row">
        <h2>{template ? template.name : 'New agent'}</h2>
        {versions.length > 1 && (
          <select aria-label="Load an earlier version" value="" onChange={(e) => {
            const v = versions.find((x) => x.version === Number(e.target.value));
            if (v) { setForm(v.config); setLoaded((n) => n + 1); }
          }}>
            <option value="">Version history</option>
            {versions.map((v) => <option key={v.version} value={v.version}>v{v.version}, {new Date(v.createdAt).toLocaleString()}</option>)}
          </select>
        )}
      </header>
      <ConfigFields form={form} set={set} setup={setup} resetKey={loaded} />
      <footer className="row">
        <small>{template ? 'Saving applies to this agent in every project, from its next run.' : ''}</small>
        <span className="links">
        {template && <button type="button" aria-label={`Duplicate ${template.name}`} disabled={busy} onClick={() => (dirty ? setConfirmDup(true) : duplicate(template))}>Duplicate</button>}
        {template && <button type="button" className="danger" onClick={() => onDelete(template)}>Delete agent…</button>}
        <button className="primary" disabled={busy || !dirty || !form.name.trim() || noTools || checking} title={noTools ? 'This model does not support tools' : checking ? 'Checking tool support…' : undefined}>{template ? `Save as v${versions[0] ? versions[0].version + 1 : template.version + 1}` : 'Create agent'}</button>
        </span>
      </footer>
      {confirmDup && template && (
        <Dialog title="Discard your unsaved changes?" onClose={() => setConfirmDup(false)}>
          <p>Duplicating copies the saved {template.name}, not your edits. Your unsaved changes will be lost.</p>
          <div className="actions">
            <button type="button" onClick={() => setConfirmDup(false)}>Cancel</button>
            <button type="button" className="danger" disabled={busy} onClick={() => { setConfirmDup(false); duplicate(template); }}>Discard and duplicate</button>
          </div>
        </Dialog>
      )}
    </form>
  );
}
