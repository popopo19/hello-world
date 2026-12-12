import { useEffect, useState } from 'react';
import type { AppState } from '../../shared/api';
import type { AgentTemplate, RuntimeInfo, SettingsView, TemplateConfig, TemplateVersion } from '../../shared/types';
import { api } from '../client';
import { Dialog, NumberInput, useAction, useOnce } from '../hooks';
import { PermissionEditor } from './permissions';
import { TeamForm } from './team';
import { MODELS, providersFor, warnings } from './runtime';
import { ModelField, isLocalOllama, useToolSupport } from './model-field';

export interface Setup { runtimes: RuntimeInfo[]; view: SettingsView }
export const loadSetup = async (): Promise<Setup> => ({ runtimes: await api.runtimes(), view: await api.getSettings() });

const blank: TemplateConfig = {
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
        {templates.map((t) => (
          <button key={t.id} className="item" aria-current={teamId === undefined && t.id === template?.id} onClick={() => pick(t.id)}>
            <span className="row"><b className="clip">{t.name}</b><small>v{t.version}</small></span>
            <small className="clip">{t.description}</small>
          </button>
        ))}
        <button className="nav quiet" aria-current={teamId === undefined && !template} onClick={() => pick(null)}>+ New agent</button>
        <div className="side-head">Teams</div>
        {state.teams.map((t) => (
          <button key={t.id} className="item" aria-current={t.id === teamId} onClick={() => setTeamId(t.id)}>
            <b className="clip">{t.name}</b>
            <small className="clip">{t.members.map((m) => m.name).join(', ')}</small>
          </button>
        ))}
        <button className="nav quiet" aria-current={teamId === null} onClick={() => setTeamId(null)}>+ New team</button>
      </section>
      {/* Keyed by version too, so saving reloads the form from what was stored. */}
      {teamId !== undefined
        ? <TeamForm key={team ? JSON.stringify(team) : 'new'} team={team} state={state} onSaved={setTeamId} onDeleted={() => setTeamId(undefined)} />
        : setup && <TemplateForm key={template ? `${template.id}:${template.version}` : 'new'} template={template} setup={setup} onSaved={pick} onDelete={setDeleting} />}
      {deleting && <DeleteTemplate template={deleting} state={state} onClose={() => setDeleting(null)} />}
    </main>
  );
}

function DeleteTemplate({ template, state, onClose }: { template: AgentTemplate; state: AppState; onClose: () => void }) {
  const { busy, act } = useAction();
  const users = state.agents.filter((a) => a.templateId === template.id);
  if (users.length) {
    return (
      <Dialog title={`${template.name} is in use`} onClose={onClose}>
        <p>Remove it from these projects first, on the agent's Permissions tab:</p>
        <ul>{users.map((a) => <li key={a.id}>{a.name} in {state.projects.find((p) => p.id === a.projectId)?.name}</li>)}</ul>
        <div className="actions"><button className="primary" onClick={onClose}>OK</button></div>
      </Dialog>
    );
  }
  return (
    <Dialog title={`Delete ${template.name}?`} onClose={onClose}>
      <p>This deletes all its versions from your library and cannot be undone. Past tasks and their costs are kept.</p>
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
  const { runtimes, view } = setup;
  const initial = template ? configOf(template) : { ...blank, expectedDurationMs: view.settings.expectedDurationMin * 60_000 };
  const [form, setForm] = useState(initial);
  const [versions, setVersions] = useState<TemplateVersion[]>([]);
  const [loaded, setLoaded] = useState(0); // remounts the permission editor when a version is loaded
  const { busy, act } = useAction();
  const set = (patch: Partial<TemplateConfig>) => setForm((f) => ({ ...f, ...patch }));
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);

  const runtime = runtimes.find((r) => r.id === form.runtime);
  const providers = providersFor(runtime, view.settings);
  const setProvider = (provider: string) => set({ provider, model: MODELS[provider]?.[1] ?? '' });
  const setRuntime = (id: string) => {
    set({ runtime: id });
    const allowed = providersFor(runtimes.find((r) => r.id === id), view.settings);
    if (!allowed.some((p) => p.id === form.provider) && allowed[0]) setProvider(allowed[0].id);
  };
  const local = isLocalOllama(form.provider, view.settings.servers);
  const supportsTools = useToolSupport(local, form.model);
  const noTools = form.runtime === 'builtin' && supportsTools === false;
  const checking = form.runtime === 'builtin' && supportsTools === 'pending';
  const problems = warnings(runtime, form.runtime, form.provider, form.permissions.modes, view);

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
      <div className="columns">
        <div>
          <label className="field"><span>Name</span><input required value={form.name} onChange={(e) => set({ name: e.target.value })} /></label>
          <label className="field"><span>Description</span><input value={form.description} onChange={(e) => set({ description: e.target.value })} /></label>
          <div className="pair">
            <label className="field"><span>Runtime</span>
              <select value={form.runtime} onChange={(e) => setRuntime(e.target.value)}>
                {!runtime && <option value={form.runtime}>{form.runtime}</option>}
                {runtimes.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
              </select>
            </label>
            <label className="field"><span>Provider</span>
              <select value={form.provider} onChange={(e) => setProvider(e.target.value)}>
                {!providers.some((p) => p.id === form.provider) && <option value={form.provider}>{form.provider}</option>}
                {providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
          </div>
          <ModelField provider={form.provider} local={local} value={form.model} onChange={(model) => set({ model })} builtin={form.runtime === 'builtin'} supportsTools={supportsTools} />
          {problems.length > 0 && <ul className="notes" aria-label="Warnings">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
          <div className="pair" key={loaded}>
            <label className="field"><span>Expected minutes</span>
              <NumberInput required value={form.expectedDurationMs / 60_000} onChange={(n) => { if (n) set({ expectedDurationMs: n * 60_000 }); }} />
              <small>You are told if a task takes longer.</small>
            </label>
            <label className="field"><span>Task budget, in dollars</span>
              <NumberInput placeholder={view.settings.taskBudgetUsd === null ? 'No limit' : String(view.settings.taskBudgetUsd)} value={form.budget.perTaskUsd ?? null}
                onChange={(n) => { const { perTaskUsd: _, ...rest } = form.budget; set({ budget: n ? { ...rest, perTaskUsd: n } : rest }); }} />
              <small>It pauses and asks you at this point.</small>
            </label>
          </div>
          <label className="field"><span>Instructions</span>
            <textarea rows={14} value={form.systemPrompt} onChange={(e) => set({ systemPrompt: e.target.value })} />
          </label>
        </div>
        <div>
          <h3>Permissions</h3>
          <p className="hint">Nothing is allowed until you allow it.</p>
          <PermissionEditor key={loaded} value={form.permissions} onChange={(permissions) => set({ permissions })} />
        </div>
      </div>
      <footer className="row">
        <small>{template ? 'Saving applies to this agent in every project, from its next run.' : ''}</small>
        <span className="links">
        {template && <button type="button" className="danger" onClick={() => onDelete(template)}>Delete agent…</button>}
        <button className="primary" disabled={busy || !dirty || !form.name.trim() || noTools || checking} title={noTools ? 'This model does not support tools' : checking ? 'Checking tool support…' : undefined}>{template ? `Save as v${versions[0] ? versions[0].version + 1 : template.version + 1}` : 'Create agent'}</button>
        </span>
      </footer>
    </form>
  );
}
