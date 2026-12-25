import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest } from '../src/shared/types';

vi.stubGlobal('window', { helloWorld: {} });
const { ApprovalCard } = await import('../src/renderer/components/approval');
const { Task } = await import('../src/renderer/components/activity');

const card = (payload: object) => renderToStaticMarkup(createElement(ApprovalCard, {
  request: { id: 'r', kind: 'permission', summary: 'ask Solo', payload: { missing: ['ask_agent'], action: { kind: 'capability' }, ...payload } } as unknown as ApprovalRequest,
}));
const task = (input: string) => renderToStaticMarkup(createElement(Task, { input }));
const linked = 'an agent the user connected you with (not the user). Only text passes between you: neither can open the other\'s files or branches';

describe('calls across a connection in the window', () => {
  it('offers no "Always allow" when the request is once only', () => {
    expect(card({})).toContain('Always allow');
    const once = card({ onceOnly: true, caller: 'Solo', callee: 'Lead' });
    expect(once).not.toContain('Always allow');
    expect(once).toContain('Allow once');
  });
  it('folds questions and tasks from a connected agent', () => {
    for (const what of ['A question', 'A task']) {
      const html = task(`${what} from Solo, ${linked}:\n\nHello`);
      expect(html).toContain(`<summary>${what} from Solo</summary>`);
    }
  });
  it('does not fold text that only resembles the opening', () => {
    expect(task('A task from Solo, an agent the user connected you with (not the user):\n\nHello')).not.toContain('<details');
    expect(task(`Fwd: A task from Solo, ${linked}:\n\nHello`)).not.toContain('<details');
  });
});
