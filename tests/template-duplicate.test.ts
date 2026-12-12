import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/core/db';
import { Store } from '../src/core/store';
import type { TemplateConfig } from '../src/shared/types';

const config: TemplateConfig = {
  name: 'Writer', description: 'Writes things', systemPrompt: 'Be brief.', runtime: 'claude-code', provider: 'anthropic', model: 'sonnet',
  permissions: { modes: { read_board: 'allow', write_files: 'ask', network: 'deny' }, commands: ['npm test'] },
  budget: { perTaskUsd: 2, perProjectUsd: 10 }, expectedDurationMs: 123_000,
};

function setup() {
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = ON');
  migrate(raw);
  return new Store(raw);
}
const strip = ({ id: _i, version: _v, ...c }: TemplateConfig & { id: string; version: number }) => c;

describe('duplicateTemplate', () => {
  it('copies every setting, with the same permission values, and starts a fresh history', () => {
    const s = setup();
    const o = s.createTemplate(config);
    s.updateTemplate(o.id, { description: 'v2' });
    s.updateTemplate(o.id, { description: 'v3' });
    const copy = s.duplicateTemplate(o.id);
    expect(copy.id).not.toBe(o.id);
    expect(copy.name).toBe('Writer copy');
    expect(copy.version).toBe(1);
    expect(strip(copy)).toEqual({ ...strip(s.getTemplate(o.id)), name: 'Writer copy' });
    expect(copy.permissions).toEqual(s.getTemplate(o.id).permissions);
    expect(s.templateVersions(copy.id)).toHaveLength(1);
    expect(s.templateVersions(o.id)).toHaveLength(3);
    expect(s.getTemplate(o.id).version).toBe(3);
  });

  it('is independent: editing one leaves the other alone', () => {
    const s = setup();
    const o = s.createTemplate(config);
    const c = s.duplicateTemplate(o.id);
    s.updateTemplate(c.id, { model: 'opus', permissions: { modes: {}, commands: [] } });
    expect(s.getTemplate(o.id)).toEqual(o);
    s.updateTemplate(o.id, { description: 'changed' });
    expect(s.getTemplate(c.id).description).toBe('Writes things');
    expect(s.getTemplate(c.id).version).toBe(2);
    s.archiveTemplate(o.id);
    expect(s.listTemplates().map((t) => t.id)).toEqual([c.id]);
  });

  it('picks a free name: copy, copy 2, copy 3', () => {
    const s = setup();
    const o = s.createTemplate(config);
    expect(s.duplicateTemplate(o.id).name).toBe('Writer copy');
    expect(s.duplicateTemplate(o.id).name).toBe('Writer copy 2');
    const c3 = s.duplicateTemplate(o.id);
    expect(c3.name).toBe('Writer copy 3');
    expect(s.duplicateTemplate(c3.id).name).toBe('Writer copy 3 copy');
    s.createTemplate({ ...config, name: 'Other' });
    expect(s.listTemplates()).toHaveLength(6);
  });

  it('refuses hidden, deleted and unknown templates', () => {
    const s = setup();
    const hidden = s.createTemplate(config, true);
    expect(() => s.duplicateTemplate(hidden.id)).toThrow();
    const o = s.createTemplate(config);
    s.archiveTemplate(o.id);
    expect(() => s.duplicateTemplate(o.id)).toThrow();
    expect(() => s.duplicateTemplate('nope')).toThrow();
    expect(s.listTemplates()).toHaveLength(0);
  });
});
