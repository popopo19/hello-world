import { describe, expect, it } from 'vitest';
import { createHandlers, dispatch } from '../src/main/handlers';
import { ApiKeys, type Cipher } from '../src/main/keys';
import { setup } from './helpers';

const cipher = (over: Partial<Cipher> = {}): Cipher => ({
  problem: () => null, encrypt: (t) => Buffer.from(t).map((b) => b ^ 1) as Buffer, decrypt: (d) => Buffer.from(d.map((b) => b ^ 1)).toString(), ...over,
});

describe('api keys', () => {
  it('are stored encrypted, and read back', async () => {
    const { app } = await setup();
    const keys = new ApiKeys(app.store, cipher());
    keys.set('openai', 'sk-secret');
    expect(keys.get('openai')).toBe('sk-secret');
    expect(JSON.stringify(app.store.getSetting('apiKeys'))).not.toContain('sk-secret');
    expect(keys.get('anthropic')).toBeUndefined();
    expect(keys.get('constructor')).toBeUndefined();
    keys.set('openai', null);
    expect(keys.get('openai')).toBeUndefined();
  });
  it('are refused when they cannot be protected', async () => {
    const { app } = await setup();
    const keys = new ApiKeys(app.store, cipher({ problem: () => 'No keyring.' }));
    expect(() => keys.set('openai', 'sk-secret')).toThrow('No keyring.');
    expect(keys.providers()).toEqual([]);
  });
  it('say so when they cannot be unlocked', async () => {
    const { app } = await setup();
    const keys = new ApiKeys(app.store, cipher({ decrypt: () => { throw new Error('bad'); } }));
    keys.set('openai', 'x');
    expect(() => keys.get('openai')).toThrow(/Could not unlock/);
  });
  it('are only taken for known providers, and go when their server does', async () => {
    const { app } = await setup();
    const keys = new ApiKeys(app.store, cipher());
    const h = createHandlers(app, { keys, changed: () => {}, pickFolder: async () => null });
    expect(await dispatch(h, 'setApiKey', ['nope', 'k'])).toMatchObject({ ok: false });
    await dispatch(h, 'saveSettings', [{ ...app.settings.get(), servers: [{ id: 'mine', name: 'Mine', baseUrl: 'http://localhost:1/v1' }] }]);
    expect(await dispatch(h, 'setApiKey', ['mine', 'k'])).toMatchObject({ ok: true });
    expect(await dispatch(h, 'saveSettings', [{ ...app.settings.get(), servers: [] }])).toMatchObject({ ok: true });
    expect(keys.providers()).toEqual([]);
  });
});
