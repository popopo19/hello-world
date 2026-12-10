import { useEffect, useState } from 'react';
import type { AgentTemplate, RuntimeInfo, SettingsView, TemplateConfig, TemplateVersion } from '../../shared/types';
import { api } from '../client';
import { NumberInput, useAction, useOnce } from '../hooks';
import { PermissionEditor } from './permissions';
import { MODELS, providersFor, warnings } from './runtime';

export interface Setup { runtimes: RuntimeInfo[]; view: SettingsView }
export const loadSetup = async (): Promise<Setup> => ({ runtimes: await api.runtimes(), view: await api.getSettings() });

const blank: TemplateConfig = {
  name: '', description: '', systemPrompt: '', runtime: 'claude-code', provider: 'anthropic', model: 'sonnet',
  permissions: { modes: {}, commands: [] }, budget: {}, expectedDurationMs: 10 * 60_000,
};
const configOf = ({ id: _id, version: _version, ...config }: AgentTemplate): TemplateConfig => config;

export function Library({ templates }: { templates: AgentTemplate[] }) {
  const [selected, setSelected] = useState<string | null>(templates[0]?.id ?? null); // null = a new one
  const template = templates.find((t) => t.id === selected);
  const setup = useOnce(loadSetup);
  return (
    <main className="split">
      <section className="list">
        <h1>Agent library</h1>
        {templates.map((t) => (
          <button key={t.id} className="item" aria-current={t.id === selected} onClick={() => setSelected(t.id)}>
            <span className="row"><b className="clip">{t.name}</b><small>v{t.version}</small></span>
            <small className="clip">{t.description}</small>
          </button>
        ))}
        <button className="nav quiet" aria-current={selected === null} onClick={() => setSelected(null)}>+ New agent</button>
      </section>
      {/* Keyed by version too, so saving reloads the form from what was stored. */}
      {setup && <TemplateForm key={template ? `${template.id}:${template.version}` : 'new'} template={template} setup={setup} onSaved={setSelected} />}
    </main>
  );
}

function TemplateForm({ template, setup, onSaved }: { template?: AgentTemplate; setup: Setup; onSaved: (id: string) => void }) {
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
          <label className="field"><span>Model</span>
            <input required list="models" value={form.model} onChange={(e) => set({ model: e.target.value })} />
            <datalist id="models">{(MODELS[form.provider] ?? []).map((m) => <option key={m} value={m} />)}</datalist>
          </label>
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
        <button className="primary" disabled={busy || !dirty || !form.name.trim()}>{template ? `Save as v${versions[0] ? versions[0].version + 1 : template.version + 1}` : 'Create agent'}</button>
      </footer>
    </form>
  );
}
