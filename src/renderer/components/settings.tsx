import { useState } from 'react';
import { PROVIDERS, type Settings as Values, type SettingsView } from '../../shared/types';
import { api } from '../client';
import { NumberInput, useAction, useOnce } from '../hooks';
import { applyTheme } from '../theme';
import { LocalServerControl } from './local-server';
import { ModelField } from './model-field';

export function Settings() {
  const loaded = useOnce(() => api.getSettings());
  const [view, setView] = useState<SettingsView | null>(null);
  const now = view ?? loaded;
  const reload = async () => setView(await api.getSettings());
  return (
    <main className="page">
      <h1>Settings</h1>
      {now && <Appearance settings={now.settings} reload={reload} />}
      {now && <Keys view={now} reload={reload} />}
      <LocalServerControl reload={reload} />
      {now && <Form key={JSON.stringify(now.settings)} saved={now.settings} reload={reload} />}
    </main>
  );
}

/** Applies and saves at once; there is no Save button for this. */
function Appearance({ settings, reload }: { settings: Values; reload: () => Promise<void> }) {
  const { busy, act } = useAction();
  return <>
    <h3>Appearance</h3>
    <label className="field"><span>Theme</span>
      <select aria-label="Theme" value={settings.theme} disabled={busy} onChange={(e) => {
        const theme = e.target.value as Values['theme'];
        void act(async () => { await api.saveSettings({ ...(await api.getSettings()).settings, theme }); applyTheme(theme); await reload(); });
      }}>
        <option value="system">System</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>
      <small>System follows your computer's light or dark setting.</small>
    </label>
  </>;
}

function Keys({ view, reload }: { view: SettingsView; reload: () => Promise<void> }) {
  const providers = [...Object.entries(PROVIDERS), ...view.settings.servers.map((s) => [s.id, s.name] as const)];
  return <>
    <h3>API keys</h3>
    <p className="hint">Encrypted by your system's password manager, and never shown to agents. If you save an Anthropic or OpenAI key, Claude Code
      or Codex will charge that key instead of using your subscription.</p>
    {view.keyProblem && <p className="warn">{view.keyProblem}</p>}
    {providers.map(([id, name]) => <Key key={id} id={id} name={name} saved={view.keys.includes(id)} disabled={!!view.keyProblem} reload={reload} />)}
  </>;
}

function Key(props: { id: string; name: string; saved: boolean; disabled: boolean; reload: () => Promise<void> }) {
  const [key, setKey] = useState('');
  const { busy, act } = useAction();
  const save = (k: string | null) => act(async () => { await api.setApiKey(props.id, k); setKey(''); await props.reload(); });
  return (
    <form className="key" onSubmit={(e) => { e.preventDefault(); void save(key); }}>
      <span>{props.name}</span>
      <input type="password" autoComplete="off" aria-label={`${props.name} API key`} placeholder={props.saved ? 'Saved' : 'Not set'} value={key} disabled={props.disabled} onChange={(e) => setKey(e.target.value)} />
      <button disabled={busy || props.disabled || !key.trim()}>Save</button>
      <button type="button" className="danger" disabled={busy || !props.saved} onClick={() => save(null)}>Remove</button>
    </form>
  );
}

type Numeric = { [K in keyof Values]: Values[K] extends number ? K : never }[keyof Values];

function Form({ saved, reload }: { saved: Values; reload: () => Promise<void> }) {
  const [form, setForm] = useState(saved);
  // Rows have ids, so editing one box does not confuse it with another.
  const [prices, setPrices] = useState(() => Object.entries(saved.prices).map(([model, price], id) => ({ id, model, price })));
  const [servers, setServers] = useState(() => saved.servers.map((server, id) => ({ id, server })));
  const [nextId, setNextId] = useState(1000);
  const { busy, act } = useAction();
  const set = (patch: Partial<Values>) => setForm((f) => ({ ...f, ...patch }));
  const value: Values = {
    ...form, servers: servers.map((s) => s.server),
    prices: Object.fromEntries(prices.filter((p) => p.model.trim()).map((p) => [p.model.trim(), p.price])),
  };
  const dirty = JSON.stringify(value) !== JSON.stringify(saved);
  const number = (id: Numeric, label: string, help?: string) => (
    <label className="field"><span>{label}</span>
      <NumberInput required value={form[id]} onChange={(n) => set({ [id]: n ?? NaN })} />
      {help && <small>{help}</small>}
    </label>
  );
  return (
    <form className="settings" onSubmit={(e) => { e.preventDefault(); void act(async () => {
      // Read again first: the side panel may have been toggled since this page loaded.
      const fresh = (await api.getSettings()).settings;
      await api.saveSettings({ ...value, navCollapsed: fresh.navCollapsed, theme: fresh.theme }); await reload();
    }); }}>
      <h3>Local model servers</h3>
      <p className="hint">Anything that speaks the OpenAI API, such as Ollama, LM Studio or vLLM. Ollama's address is http://localhost:11434/v1.</p>
      {servers.map(({ id, server }) => {
        const change = (patch: Partial<typeof server>) => setServers((all) => all.map((s) => (s.id === id ? { id, server: { ...server, ...patch } } : s)));
        return (
          <div key={id} className="line">
            <input aria-label="Server id" required placeholder="id, such as ollama" value={server.id} disabled={saved.servers.some((s) => s.id === server.id) && id < 1000} onChange={(e) => change({ id: e.target.value })} />
            <input aria-label="Server title" required placeholder="Title" value={server.name} onChange={(e) => change({ name: e.target.value })} />
            <input aria-label="Server address" required className="wide" placeholder="http://localhost:11434/v1" value={server.baseUrl} onChange={(e) => change({ baseUrl: e.target.value })} />
            <label><input type="checkbox" checked={server.free} onChange={(e) => change({ free: e.target.checked })} /> Free / runs on this computer</label>
            <button type="button" className="danger" onClick={() => setServers((all) => all.filter((s) => s.id !== id))}>Remove</button>
          </div>
        );
      })}
      <button type="button" onClick={() => { setServers([...servers, { id: nextId, server: { id: '', name: '', baseUrl: '', free: false } }]); setNextId(nextId + 1); }}>Add server</button>

      <h3>Agents talking to each other</h3>
      <div className="grid">
        {number('commMaxMessages', 'Messages per agent')}
        {number('commMaxTokens', 'Tokens per agent')}
        {number('commWindowMin', 'Counted over, in minutes', 'Past either limit, the agents wait for you.')}
        {number('callTimeoutMin', 'Reply within, in minutes', 'Time spent waiting for you does not count.')}
        {number('maxCallDepth', 'Longest chain of calls')}
      </div>

      <h3>Tasks</h3>
      <div className="grid">
        {number('expectedDurationMin', 'Expected minutes', 'For new agents in the library.')}
        <label className="field"><span>Task budget, in dollars</span>
          <NumberInput placeholder="No limit" value={form.taskBudgetUsd} onChange={(n) => set({ taskBudgetUsd: n })} />
          <small>For agents without their own.</small>
        </label>
      </div>

      <h3>Memory</h3>
      <div className="grid">
        {number('memoryLimitChars', 'Size limit, in characters', 'Past this, the oldest entries are merged.')}
        {/* Summaries for Claude Code agents go through Claude, so the list is Anthropic's. */}
        <ModelField label="Model for summaries" provider="anthropic" local={false} builtin={false} supportsTools={null}
          value={form.summaryModel} onChange={(summaryModel) => set({ summaryModel })} hint="For Claude Code agents. Others use their own." />
      </div>

      <h3>Prices</h3>
      <p className="hint">Dollars per million tokens, used when a runtime does not report its cost. A model that is not listed counts as free, so budgets will not stop it.</p>
      {prices.length > 0 && <div className="line"><small>Model</small><small>In</small><small>Cached</small><small>Out</small><span /></div>}
      {prices.map((row) => {
        const change = (patch: Partial<typeof row>) => setPrices((all) => all.map((p) => (p.id === row.id ? { ...p, ...patch } : p)));
        const box = (k: keyof typeof row.price, label: string) =>
          <NumberInput required aria-label={`${label} price`} value={row.price[k]} onChange={(n) => change({ price: { ...row.price, [k]: n ?? NaN } })} />;
        return (
          <div key={row.id} className="line">
            <input aria-label="Model id" required value={row.model} onChange={(e) => change({ model: e.target.value })} />
            {box('input', 'In')}{box('cached', 'Cached')}{box('output', 'Out')}
            <button type="button" className="danger" onClick={() => setPrices((all) => all.filter((p) => p.id !== row.id))}>Remove</button>
          </div>
        );
      })}
      <button type="button" onClick={() => { setPrices([...prices, { id: nextId, model: '', price: { input: 0, output: 0, cached: 0 } }]); setNextId(nextId + 1); }}>Add price</button>

      <h3>Tool folders</h3>
      <p className="hint">Folders that commands may read, such as /home/you/.cargo. One per line. Tools in /usr are always there.</p>
      <ToolPaths value={form.toolPaths} onChange={(toolPaths) => set({ toolPaths })} />

      <footer className="actions"><button className="primary" disabled={busy || !dirty}>Save settings</button></footer>
    </form>
  );
}

/** Holds raw text so a half-typed line is not trimmed away. */
function ToolPaths({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const [text, setText] = useState(value.join('\n'));
  return <textarea className="mono" aria-label="Tool folders" rows={3} value={text} onChange={(e) => {
    setText(e.target.value);
    onChange(e.target.value.split('\n').map((s) => s.trim()).filter(Boolean));
  }} />;
}
