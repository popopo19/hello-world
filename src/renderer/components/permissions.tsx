import { useRef, useState } from 'react';
import type { AccessMode, PermissionSet } from '../../shared/types';
import { AVAILABLE, MODE } from '../labels';

/**
 * Edits a template's grants, or with `base`, one agent's exceptions to its template.
 * The commands box holds raw text so a half-typed line is not trimmed away.
 */
export function PermissionEditor(props: { value: PermissionSet; onChange: (p: PermissionSet) => void; base?: PermissionSet }) {
  const { value, onChange, base } = props;
  const [commands, setCommands] = useState(value.commands.join('\n'));
  const setMode = (id: (typeof AVAILABLE)[number]['id'], mode: string) => {
    const modes = { ...value.modes };
    if (mode) modes[id] = mode as AccessMode; else delete modes[id];
    onChange({ ...value, modes });
  };
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const q = query.trim().toLowerCase();
  const shown = AVAILABLE.filter((c) => !q || c.label.toLowerCase().includes(q) || c.help.toLowerCase().includes(q));
  return (
    <div className="perms">
      <div className="perm-search">
        <input ref={searchRef} type="search" aria-label="Search permissions" placeholder="Search permissions" value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Escape' && query) { e.preventDefault(); e.stopPropagation(); setQuery(''); } }} />
        {query && <button type="button" className="ghost" aria-label="Clear permission search" onClick={() => { setQuery(''); searchRef.current?.focus(); }}>Clear</button>}
      </div>
      {q && shown.length === 0 && <p className="perm-none" role="status">No matching permissions</p>}
      {shown.map((c, i) => [
        c.group !== shown[i - 1]?.group && <h4 key={c.group}>{c.group}</h4>,
        <label key={c.id} className="perm">
          <span><b>{c.label}</b><small>{c.help}</small></span>
          <select value={value.modes[c.id] ?? (base ? '' : 'ask')} data-mode={value.modes[c.id] ?? base?.modes[c.id] ?? 'ask'}
            onChange={(e) => setMode(c.id, e.target.value)}>
            {base && <option value="">From template ({MODE[base.modes[c.id] ?? 'ask']})</option>}
            {(['allow', 'ask', 'deny'] as const).map((m) => <option key={m} value={m}>{MODE[m]}</option>)}
          </select>
        </label>,
      ])}
      <label className="field">
        <span>{base ? 'More commands allowed without asking' : 'Commands allowed without asking'}</span>
        <textarea className="mono" rows={3} value={commands} placeholder={'npm test\nnpm run lint *'}
          onChange={(e) => {
            setCommands(e.target.value);
            onChange({ ...value, commands: e.target.value.split('\n').map((s) => s.trim()).filter(Boolean) });
          }} />
        <small>One per line. End a line with “ *” to allow any plain arguments.{base?.commands.length ? ` The template already allows: ${base.commands.join(', ')}.` : ''}</small>
      </label>
    </div>
  );
}
