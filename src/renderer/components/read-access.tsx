import { useState } from 'react';
import type { AccessMode, ReadGrant } from '../../shared/types';
import { usableGrants } from '../../shared/read-grants';
import { MAX_READ_PATHS } from '../../shared/types';
import { api } from '../client';
import { useAction, useLive } from '../hooks';

/** The grants that can be read right now. */
const usable = usableGrants;

/** The words of the warning, for the panel and the network approval prompt. */
export const networkWarning = (paths: string[]) =>
  `This agent can read ${paths.join(', ')} and can use the network, so it could send what it reads elsewhere.`;

/**
 * One agent's extra access: folders and files outside its own, picked by the user with the system's picker (read-only; the window
 * never sends a typed path) or asked for by the agent and approved. It is per agent, kept apart from the template.
 * `mode` is the agent's Extra read access setting and `network` its Use the network setting, both as they stand now.
 */
export function ReadAccess({ agent, mode, network }: { agent: { id: string; name: string }; mode: AccessMode; network: AccessMode }) {
  // The agent may have just been removed while this was still showing: that is not an error worth a message.
  const grants = useLive(`read-grants:${agent.id}`, () => api.readGrantList(agent.id).catch(() => [] as ReadGrant[]));
  const { busy, act } = useAction();
  const [added, setAdded] = useState('');
  const add = (kind: 'folder' | 'file') => act(async () => {
    setAdded('');
    const g = await api.readGrantAdd({ agentId: agent.id, kind });
    if (g) setAdded(`Added ${g.path}.${network === 'allow' && mode !== 'deny' ? ' This agent can also use the network.' : ''}`);
  });
  const list = grants ?? [];
  const risky = network === 'allow' && mode !== 'deny' && usable(list).length > 0;
  return (
    <section className="read-access" aria-label="Extra read access">
      <h3>Folders and files it can use</h3>
      <p className="hint">
        Outside {agent.name}'s own folder. Pick them here (read-only), or approve one when the agent asks.
        {mode === 'deny' ? ' Extra read access is set to Never, so none of these can be read.' : mode === 'ask' ? ' Reads from ones you picked ask first; ones you approved do not.' : ''}
      </p>
      {risky && <ul className="notes" aria-label="Network warning"><li>{networkWarning(usable(list).map((g) => g.path))}</li></ul>}
      {list.length === 0
        ? <p className="hint">None. Nothing outside its own folder can be read.</p>
        : <ul className="paths" aria-label="Granted paths">
          {list.map((g) => (
            <li key={g.path}>
              <div className="path-main">
                <code title={g.path}>{g.path}</code>
                <small>{g.kind === 'folder' ? 'Folder' : 'File'}, {g.write ? 'read and write' : 'read-only'}{g.approved && ', approved when it asked'}</small>
                {g.missing && <small className="bad">Missing: skipped when the agent starts</small>}
                {g.refused && <small className="bad">{g.refused}</small>}
                {g.tooLarge && <small className="bad">Too large, not usable: it has too many files to check for secrets. Pick a smaller folder.</small>}
                {g.gitRepo && !g.missing && <small>A git repository: its history is not readable through this, and <code>.git</code> is hidden.</small>}
              </div>
              <button className="link danger" disabled={busy} aria-label={`Remove ${g.path}`}
                onClick={() => void act(() => api.readGrantRemove({ agentId: agent.id, path: g.path }))}>Remove</button>
            </li>
          ))}
        </ul>}
      <div className="row">
        <button disabled={busy || list.length >= MAX_READ_PATHS} onClick={() => void add('folder')}>Add folder…</button>
        <button disabled={busy || list.length >= MAX_READ_PATHS} onClick={() => void add('file')}>Add file…</button>
        {list.length >= MAX_READ_PATHS && <small>At most {MAX_READ_PATHS} paths.</small>}
      </div>
      {added && <p className="hint" role="status">{added}</p>}
    </section>
  );
}

/** Who "Read other agents' worktrees" lets this agent read: the agents in its reach, read-only. `mode` is the setting as edited now. */
export function WorktreeReadScope({ agent, mode }: { agent: { id: string; name: string }; mode: AccessMode }) {
  const names = useLive(`worktree-scope:${agent.id}`, () => api.worktreeReadScope(agent.id).catch(() => [] as string[]));
  return (
    <section className="read-access" aria-label="Other agents' worktrees">
      <h3>Other agents' worktrees it can read</h3>
      <p className="hint">
        {mode === 'deny' ? "Read other agents' worktrees is set to Never: none of these can be read."
          : `${mode === 'ask' ? 'Asks you first, naming the agent. ' : ''}Read-only; never .git or secret-looking files. Based on who ${agent.name} can reach in the same repository. Reads while it works are text only; to let it open images and other files, start a new run.`}
      </p>
      {(names ?? []).length === 0 ? <p className="hint">None in reach.</p> : <ul className="paths" aria-label="Readable worktrees">{(names ?? []).map((n, i) => <li key={`${i}:${n}`}>{n}</li>)}</ul>}
    </section>
  );
}

/** Shown in the network approval prompt when the agent has paths it could read. */
export function NetworkReadWarning({ agentId }: { agentId: string }) {
  const grants = useLive(`read-grants:${agentId}`, () => api.readGrantList(agentId).catch(() => [] as ReadGrant[]));
  const paths = usable(grants ?? []).map((g) => g.path);
  if (!paths.length) return null;
  return <ul className="notes" aria-label="Network warning"><li>{networkWarning(paths)}</li></ul>;
}
