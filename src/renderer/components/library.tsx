import { useEffect, useState } from 'react';
import type { AgentTemplate, TemplateConfig, TemplateVersion } from '../../shared/types';
import { api } from '../client';
import { useAction } from '../hooks';
import { PermissionEditor } from './permissions';

const blank: TemplateConfig = {
  name: '', description: '', systemPrompt: '', runtime: 'claude-code', provider: 'anthropic', model: 'sonnet',
  permissions: { modes: {}, commands: [] }, budget: {}, expectedDurationMs: 10 * 60_000,
};
const configOf = ({ id: _id, version: _version, ...config }: AgentTemplate): TemplateConfig => config;

export function Library({ templates }: { templates: AgentTemplate[] }) {
  const [selected, setSelected] = useState<string | null>(templates[0]?.id ?? null); // null = a new one
  const template = templates.find((t) => t.id === selected);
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
      <TemplateForm key={template ? `${template.id}:${template.version}` : 'new'} template={template} onSaved={setSelected} />
    </main>
  );
}

function TemplateForm({ template, onSaved }: { template?: AgentTemplate; onSaved: (id: string) => void }) {
  const initial = template ? configOf(template) : blank;
  const [form, setForm] = useState(initial);
  const [versions, setVersions] = useState<TemplateVersion[]>([]);
  const [loaded, setLoaded] = useState(0); // remounts the permission editor when a version is loaded
  const { busy, act } = useAction();
  const set = (patch: Partial<TemplateConfig>) => setForm((f) => ({ ...f, ...patch }));
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);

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
            <label className="field"><span>Runtime</span><select value={form.runtime} disabled><option value="claude-code">Claude Code</option></select></label>
            <label className="field"><span>Model</span>
              <input required list="models" value={form.model} onChange={(e) => set({ model: e.target.value })} />
              <datalist id="models">{['haiku', 'sonnet', 'opus', 'fable'].map((m) => <option key={m} value={m} />)}</datalist>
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
