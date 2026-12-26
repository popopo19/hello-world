import { useRef, useState } from 'react';
import type { AccessMode, PermissionSet, Reach } from '../../shared/types';
import { AVAILABLE, MODE } from '../labels';

const REACH: Record<Reach, { label: string; help: string }> = {
  team: { label: 'Team', help: 'Can ask and hand tasks to agents in its own team only. (A floating agent can reach other floating agents.)' },
  siblings: { label: 'Siblings', help: 'Also the agents of its own sub-teams (at any depth) and of the teams that share its parent (other top-level teams, for a top-level team), but not those teams\' own sub-teams. A floating agent still reaches only other floating agents.' },
  org: { label: 'Organization', help: 'Can ask and hand tasks to any agent in the project, in any team or floating.' },
};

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
  const setReach = (r: string) => {
    const { reach: _drop, ...rest } = value;
    onChange(r ? { ...rest, reach: r as Reach } : rest);
  };
  const shownReach = value.reach ?? base?.reach ?? 'team';
  return (
    <div className="perms">
      <label className="field reach-field"><span>Who this agent can reach</span>
        <select aria-label="Reach" value={value.reach ?? (base ? '' : 'team')} onChange={(e) => setReach(e.target.value)}>
          {base && <option value="">From template ({REACH[base.reach ?? 'team'].label})</option>}
          {(Object.keys(REACH) as Reach[]).map((r) => <option key={r} value={r}>{REACH[r].label}</option>)}
        </select>
        <small>{REACH[shownReach].help} Calls are text only and give no file access. A call to another team follows the permission (no prompt if it is Allow or YOLO is on). A call across a standalone-project connection always asks.</small>
      </label>
      <div className="perm-search">
        <input ref={searchRef} type="search" aria-label="Search permissions" placeholder="Search permissions" value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Escape' && query) { e.preventDefault(); e.stopPropagation(); setQuery(''); } }} />
        {query && <button type="button" className="ghost" aria-label="Clear permission search" onClick={() => { setQuery(''); searchRef.current?.focus(); }}>Clear</button>}
      </div>
      {q && shown.length === 0 && <p className="perm-none" role="status">No matching permissions</p>}
      {shown.map((c, i) => {
        // Approving others' requests is Allow or Never: there is no "Ask me".
        const noAsk = (c.id as string) === 'approve_requests';
        const template = base?.modes[c.id];
        const inherited: AccessMode = noAsk ? (template === 'allow' ? 'allow' : 'deny') : template ?? 'ask';
        const options: AccessMode[] = noAsk ? ['allow', 'deny'] : ['allow', 'ask', 'deny'];
        // A stored "ask" (e.g. from an import) is off, so show it as Never.
        const stored = value.modes[c.id];
        const own = noAsk && stored === 'ask' ? 'deny' : stored;
        return [
          c.group !== shown[i - 1]?.group && <h4 key={c.group}>{c.group}</h4>,
          <label key={c.id} className="perm">
            <span><b>{c.label}</b><small>{c.help}</small></span>
            <select value={own ?? (base ? '' : inherited)} data-mode={own ?? inherited}
              onChange={(e) => setMode(c.id, e.target.value)}>
              {base && <option value="">From template ({MODE[inherited]})</option>}
              {options.map((m) => <option key={m} value={m}>{MODE[m]}</option>)}
            </select>
          </label>,
        ];
      })}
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
