import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '..', 'src/renderer');
const css = readFileSync(join(root, 'style.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: (m[1] ?? '').trim(), body: m[2] ?? '' }));
const tsx = readFileSync(join(root, 'components/dashboard.tsx'), 'utf8');
const rule = (sel: string) => rules.filter((r) => r.sel === sel).map((r) => r.body).join(' ');

describe('project agent column keeps its header visible', () => {
  it('the column itself does not scroll; the header is fixed height', () => {
    expect(rule('.list.project-col')).toMatch(/overflow:\s*hidden/);
    expect(rule('.project-col-head')).toMatch(/flex:\s*none/);
  });
  it('the agent list area is the scroller and can shrink', () => {
    const b = rule('.project-col-body');
    expect(b).toMatch(/min-height:\s*0/);
    expect(b).toMatch(/overflow-y:\s*auto/);
  });
  it('the project name is one line with the full name in a title', () => {
    expect(tsx).toContain('<h1 className="clip" title={project.name}>{project.name}</h1>');
    expect(rule('.clip')).toMatch(/text-overflow:\s*ellipsis/);
  });
  it('the name sits in the header and the agent rows in the body', () => {
    const head = tsx.indexOf('project-col-head'), body = tsx.indexOf('project-col-body');
    expect(head).toBeGreaterThan(-1);
    expect(tsx.indexOf('{project.name}</h1>')).toBeLessThan(body);
    expect(tsx.indexOf('<div className="agents-head">')).toBeGreaterThan(body);
  });
});
