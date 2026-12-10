import { useState } from 'react';
import type { Project } from '../../shared/types';
import { api } from '../client';
import { useAction, useLive } from '../hooks';
import { when } from '../labels';
import { Markdown } from './markdown';

export function Board({ project }: { project: Project }) {
  const posts = useLive(project.id, () => api.listPosts(project.id));
  const [text, setText] = useState('');
  const { busy, act } = useAction();
  return (
    <section className="pane">
      <div className="scroll">
        <h2>Message board</h2>
        <form className="post" onSubmit={(e) => { e.preventDefault(); void act(async () => { await api.post(project.id, text); setText(''); }); }}>
          <textarea aria-label="New post" rows={3} placeholder="Post an update for every agent that may read the board" value={text} onChange={(e) => setText(e.target.value)} />
          <div className="actions"><button className="primary" disabled={busy || !text.trim()}>Post</button></div>
        </form>
        {posts?.length === 0 && <p className="hint">No posts yet.</p>}
        {posts?.toReversed().map((p) => (
          <article key={p.id} className="entry">
            <div className="row"><b>{p.instanceId ? p.author : 'You'}</b><small>{when(p.createdAt)}</small></div>
            <Markdown text={p.text} />
            {p.tags.length > 0 && <small>{p.tags.map((t) => `#${t}`).join(' ')}</small>}
          </article>
        ))}
      </div>
    </section>
  );
}
