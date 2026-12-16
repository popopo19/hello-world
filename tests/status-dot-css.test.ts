import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const css = readFileSync(join(__dirname, '..', 'src/renderer/style.css'), 'utf8');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: (m[1] ?? '').trim(), body: m[2] ?? '' }));

describe('working status dot CSS', () => {
  it('green and pulsing for a running agent', () => {
    const r = rules.filter((x) => x.sel.split(',').some((s) => s.trim() === '.status[data-status=running]::before'));
    expect(r.length).toBeGreaterThan(0);
    expect(r.some((x) => x.body.includes('var(--ok)') && x.body.includes('breathe'))).toBe(true);
  });
  it('never uses the accent for a running dot', () => {
    const bad = rules.filter((x) => /\[data-(status|call)=running\]::before/.test(x.sel) && x.body.includes('var(--accent)'));
    expect(bad).toEqual([]);
  });
  it('reduced motion stops the pseudo-element animation', () => {
    const m = css.match(/@media \(prefers-reduced-motion: reduce\) \{([^@]*?animation: none !important;[^@]*?)\}\s*\n/);
    expect(m).not.toBeNull();
    expect(m![1]).toContain('.status::before');
  });
});
