import { useEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import type { AgentIdentity, TemplateConfig } from '../../shared/types';
import { api, onEvent } from '../client';
import { useOnce } from '../hooks';
import { ConfigFields, useConfigFields } from './config-fields';
import { loadSetup, type Setup } from './library';
import { Markdown } from './markdown';
import { ReadAccess, WorktreeReadScope } from './read-access';

/**
 * The Identity tab: everything that defines one agent, edited on that agent only (never the library template).
 * Used for project agents and standalone agents alike. It reloads when the agent starts or stops and when the app's state changes.
 */
export function AgentIdentityTab({ agentId, status, footer }: { agentId: string; status: string; footer?: ReactNode }) {
  const [view, setView] = useState<AgentIdentity | null>(null);
  const [problem, setProblem] = useState('');
  const [result, setResult] = useState<Result>(null);
  const setup = useOnce(loadSetup);
  const dirty = useRef(false);
  // A reload asked for while the form is saving is dropped (it would look like an outside change); `saves` reloads once after.
  const saving = useRef(0); // odd while saving
  const [saves, setSaves] = useState(0);
  const setSaving = (on: boolean) => { saving.current++; if (!on) setSaves((n) => n + 1); };
  const shown = useRef<AgentIdentity | null>(null);
  shown.current = view;
  useEffect(() => {
    let live = true;
    let newest = 0; // answers can arrive out of order
    const load = () => {
      const mine = ++newest;
      const at = saving.current;
      api.agentIdentity({ agentId }).then((v) => {
        if (!live || mine !== newest || at % 2 || at !== saving.current) return;
        const old = shown.current;
        if (old?.agentId === v.agentId && old.configVersion !== v.configVersion && dirty.current) {
          setResult({ ok: false, text: 'These settings changed elsewhere, so the form was reloaded without your unsaved changes.' });
        }
        setView(v); setProblem('');
      }, (e: Error) => { if (live && mine === newest) setProblem(e.message); });
    };
    load();
    const stop = onEvent((e) => { if (e.type === 'changed') load(); });
    return () => { live = false; stop(); };
  }, [agentId, status, saves]);
  if (problem) return <div className="scroll"><p className="warn" role="alert">{problem}</p></div>;
  if (!view || !setup) return <div className="scroll"><p className="hint">Loading…</p></div>;
  // Keyed so the form reloads from what was stored after a save or reset; the saved/failed message lives out here and survives that.
  return <IdentityForm key={`${view.agentId}:${view.configVersion}`} dirtyRef={dirty} setSaving={setSaving} view={view} setup={setup} onView={setView} result={result} setResult={setResult} footer={footer} />;
}

type Result = { ok: boolean; text: string } | null;
function IdentityForm({ view, setup, onView, result, setResult, footer, dirtyRef, setSaving }: { dirtyRef: MutableRefObject<boolean>; setSaving: (on: boolean) => void; view: AgentIdentity; setup: Setup; onView: (v: AgentIdentity) => void; result: Result; setResult: (r: Result) => void; footer?: ReactNode }) {
  const [form, setForm] = useState<TemplateConfig>(view.config);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<TemplateConfig>) => { setResult(null); setForm((f) => ({ ...f, ...patch })); };
  const dirty = JSON.stringify(form) !== JSON.stringify(view.config);
  dirtyRef.current = dirty;
  const { noTools, checking } = useConfigFields(form, setup);

  const run = async (fn: () => Promise<AgentIdentity>, done: string) => {
    setBusy(true);
    setSaving(true);
    try { onView(await fn()); setResult({ ok: true, text: done }); } catch (e) { setResult({ ok: false, text: `Not saved: ${(e as Error).message}` }); } finally { setBusy(false); setSaving(false); }
  };

  return (
    <div className="scroll identity">
    <form className="identity" onSubmit={(e) => { e.preventDefault(); void run(() => api.agentIdentitySave({ agentId: view.agentId, config: form, baseInstructions: view.config.systemPrompt }), 'Saved on this agent. It takes effect on the next run.'); }}>
      <section aria-label="Instructions as saved">
        <h3>Instructions</h3>
        <div className="identity-prompt" tabIndex={0} aria-label="Instructions, rendered">
          {view.config.systemPrompt.trim() ? <Markdown text={view.config.systemPrompt} /> : <p className="hint">No instructions.</p>}
        </div>
      </section>
      <ConfigFields form={form} set={set} setup={setup} />
      <p className="hint">
        Saved on this agent only, not in the library. Takes effect on the next run, except permissions, which apply at once, even while it works.
        {view.running && ' This agent is running now: its current run keeps the other settings it started with.'}
      </p>
      <div className="row identity-actions">
        <span role="status" className={result && !result.ok ? 'warn' : 'hint'}>{result?.text ?? (dirty ? 'Unsaved changes.' : '')}</span>
        <span className="links">
          <button className="primary" disabled={busy || !dirty || !form.name.trim() || noTools || checking}
            title={noTools ? 'This model does not support tools' : checking ? 'Checking tool support…' : undefined}>Save</button>
        </span>
      </div>
    </form>
    {/* Outside the form: its buttons must not submit it. Shows the permissions as edited, saved or not. */}
    <ReadAccess agent={{ id: view.agentId, name: view.agentName }} mode={form.permissions.modes.read_extra ?? 'ask'} network={form.permissions.modes.network ?? 'ask'} />
    <WorktreeReadScope agent={{ id: view.agentId, name: view.agentName }} mode={form.permissions.modes.read_worktrees ?? 'ask'} />
    {footer}
    </div>
  );
}
