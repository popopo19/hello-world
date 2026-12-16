import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '..', 'src/renderer');
const css = readFileSync(join(root, 'style.css'), 'utf8');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: (m[1] ?? '').trim(), body: m[2] ?? '' }));
const tsx = readFileSync(join(root, 'components/dashboard.tsx'), 'utf8');

describe('clone row menu anchor', () => {
  it('the clone list item is the positioned anchor for the absolute menu', () => {
    expect(rules.some((r) => r.sel === '.clone-list > li' && /position:\s*relative/.test(r.body))).toBe(true);
  });
  it('the clone menu starts at the row edge, like the whole-row menu', () => {
    expect(rules.some((r) => r.sel === '.clone-list .agent-menu' && /left:\s*0/.test(r.body))).toBe(true);
  });
  it('the clone menu is rendered inside the clone li, next to its button', () => {
    const li = tsx.slice(tsx.indexOf('<li key={c.id}>'), tsx.indexOf('</li>', tsx.indexOf('<li key={c.id}>')));
    expect(li).toContain('<AgentMenu isClone');
    expect(li).toContain('className="item clone"');
  });
});
