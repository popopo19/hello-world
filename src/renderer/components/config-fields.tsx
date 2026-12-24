import type { TemplateConfig } from '../../shared/types';
import { NumberInput } from '../hooks';
import { PermissionEditor } from './permissions';
import { DEFAULT_MODEL, providersFor, warnings } from './runtime';
import { ModelField, isLocalOllama, useToolSupport } from './model-field';
import type { Setup } from './library';

// The fields of an agent's configuration, shared by the library editor and the team member editor.
// `resetKey` remounts the number and permission fields when the whole form is replaced.
export function useConfigFields(form: TemplateConfig, setup: Setup) {
  const { runtimes, view } = setup;
  const runtime = runtimes.find((r) => r.id === form.runtime);
  const local = isLocalOllama(form.provider, view.settings.servers);
  const supportsTools = useToolSupport(local, form.model);
  return {
    noTools: form.runtime === 'builtin' && supportsTools === false,
    checking: form.runtime === 'builtin' && supportsTools === 'pending',
    runtime, local, supportsTools,
  };
}

export function ConfigFields({ form, set, setup, resetKey = 0 }: {
  form: TemplateConfig; set: (patch: Partial<TemplateConfig>) => void; setup: Setup; resetKey?: number;
}) {
  const { runtimes, view } = setup;
  const { runtime, local, supportsTools } = useConfigFields(form, setup);
  const providers = providersFor(runtime, view.settings);
  const setProvider = (provider: string) => set({ provider, model: DEFAULT_MODEL[provider] ?? '' });
  const setRuntime = (id: string) => {
    set({ runtime: id });
    const allowed = providersFor(runtimes.find((r) => r.id === id), view.settings);
    if (!allowed.some((p) => p.id === form.provider) && allowed[0]) setProvider(allowed[0].id);
  };
  const problems = warnings(runtime, form.runtime, form.provider, form.permissions.modes, view);
  return (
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
        <ModelField key={form.provider} provider={form.provider} local={local} value={form.model} onChange={(model) => set({ model })} builtin={form.runtime === 'builtin'} codex={form.runtime === 'codex'} supportsTools={supportsTools} />
        {problems.length > 0 && <ul className="notes" aria-label="Warnings">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
        <div className="pair" key={resetKey}>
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
        <PermissionEditor key={resetKey} value={form.permissions} onChange={(permissions) => set({ permissions })} />
      </div>
    </div>
  );
}
