import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { AgentInstance, ApprovalRequest } from '../src/shared/types';

vi.stubGlobal('window', { helloWorld: {} });
const { ApprovalCard } = await import('../src/renderer/components/approval');

const agent = { id: 'a', name: 'A', worktreePath: '/home/u/wt' } as AgentInstance;
const card = (summary: string) => renderToStaticMarkup(createElement(ApprovalCard, {
  agent, request: { id: 'r', kind: 'permission', summary, payload: {} } as unknown as ApprovalRequest,
}));

describe('full paths on hover', () => {
  it('an approval detail with a shortened path has the full text as its tooltip', () => {
    expect(card('Write /home/u/wt/src/a.ts')).toContain('<pre title="Write /home/u/wt/src/a.ts">Write src/a.ts</pre>');
  });
  it('has no tooltip when nothing was shortened', () => {
    expect(card('Write /etc/hosts')).toContain('<pre>Write /etc/hosts</pre>');
  });
});
