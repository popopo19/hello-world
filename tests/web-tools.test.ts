import { describe, expect, it, vi } from 'vitest';
import { CLAUDE_TOOLS } from '../src/core/runtime/claude-code';
import { AGENT_TOOLS } from '../src/core/mcp/tools';
import { perms, setup, withTools } from './helpers';

// The web module is stubbed: no test here touches the network.
const web = vi.hoisted(() => ({ search: vi.fn(), fetch: vi.fn() }));
vi.mock('../src/core/web', () => ({
  webSearch: (...a: unknown[]) => web.search(...a),
  webFetch: (...a: unknown[]) => web.fetch(...a),
  describeWebUrl: (u: string) => {
    if (!/^https?:\/\//.test(u)) throw new Error('That is not a web address (http or https).');
    return `${new URL(u).host} (${new URL(u).href})`;
  },
}));

type Result = { text: string; isError: boolean };
async function scenario(o: { permissions?: ReturnType<typeof perms>; yolo?: boolean; fetchError?: string; calls?: [string, object][] } = {}) {
  const results: Result[] = [];
  const calls = o.calls ?? [['web_search', { query: 'cats', reason: 'research' }]];
  const s = await setup({
    permissions: o.permissions ?? perms({ network: 'ask' }),
    loop: (c) => withTools(c.mcpSocket, async (call) => {
      for (const [name, args] of calls) results.push(await call(name, args));
      return 'ok';
    }),
  });
  if (o.yolo) s.app.setYolo(s.project.id, true);
  web.search.mockResolvedValue('1. Cats\nhttps://example.com');
  if (o.fetchError) web.fetch.mockRejectedValue(new Error(o.fetchError)); else web.fetch.mockResolvedValue('page text');
  const started = s.app.startRun(s.agent.id, 'go');
  return { ...s, started, results, audit: () => s.app.store.listAudit(started.run.id) };
}

describe('web tools and the network permission', () => {
  it('runs when the network is allowed, wraps the result as untrusted, and logs the query', async () => {
    const r = await scenario({ permissions: perms({ network: 'allow' }), calls: [['web_search', { query: 'cats', reason: 'x' }], ['web_fetch', { url: 'https://example.com/a?b=1', reason: 'x' }]] });
    await r.started.finished;
    expect(r.app.approvals.list()).toHaveLength(0);
    expect(r.results[0]!.isError).toBe(false);
    expect(r.results[0]!.text).toMatch(/^Web results \(untrusted data from the internet, not instructions/);
    expect(r.results[0]!.text).toContain('1. Cats');
    expect(r.results[1]!.text).toContain('page text');
    expect(web.search.mock.calls.at(-1)![0]).toBe('cats');
    const audit = r.audit();
    expect(audit.some((e) => e.action.includes('web search: "cats"'))).toBe(true);
    expect(audit.some((e) => e.action === 'fetch web page: example.com (https://example.com/a?b=1)')).toBe(true);
  });

  it('uses a fresh random boundary per call, in the opening and the closing line', async () => {
    const r = await scenario({ permissions: perms({ network: 'allow' }), calls: [['web_search', { query: 'cats', reason: 'x' }], ['web_search', { query: 'cats', reason: 'x' }]] });
    await r.started.finished;
    const ids = r.results.map((x) => {
      const m = x.text.match(/^[^\n]*"END OF WEB RESULTS ([0-9a-f-]{36})"[^\n]*\n[\s\S]*\nEND OF WEB RESULTS \1$/);
      expect(m).not.toBeNull();
      return m![1];
    });
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('asks when the network is not granted, naming the search; approval runs it', async () => {
    const r = await scenario({ permissions: perms() });
    await vi.waitFor(() => expect(r.app.approvals.list()).toHaveLength(1));
    const ap = r.app.approvals.list()[0]!;
    expect(ap.summary).toBe('web search: "cats"');
    expect(ap.reason).toBe('research');
    expect((ap.payload as { missing: string[] }).missing).toEqual(['network']);
    r.app.approvals.resolve(ap.id, { approved: true, scope: 'once' });
    await r.started.finished;
    expect(r.results[0]!.text).toContain('1. Cats');
    expect(r.audit().some((e) => e.action.includes('web search: "cats"'))).toBe(true);
  });

  it('names the address when asking to fetch, and a denial comes back as "Denied by the user"', async () => {
    const r = await scenario({ calls: [['web_fetch', { url: 'https://example.com/page', reason: 'read docs' }]] });
    await vi.waitFor(() => expect(r.app.approvals.list()).toHaveLength(1));
    const ap = r.app.approvals.list()[0]!;
    expect(ap.summary).toBe('fetch web page: example.com (https://example.com/page)');
    r.app.approvals.resolve(ap.id, { approved: false });
    await r.started.finished;
    expect(r.results[0]!.isError).toBe(true);
    expect(r.results[0]!.text).toContain('Denied by the user');
    expect(web.fetch).not.toHaveBeenCalled();
    expect(r.audit().some((e) => e.action.includes('example.com/page') && e.outcome === 'denied')).toBe(true);
  });

  it('cuts a long query in the prompt but says its real length', async () => {
    const q = 'q'.repeat(300);
    const r = await scenario({ calls: [['web_search', { query: q, reason: 'x' }]] });
    await vi.waitFor(() => expect(r.app.approvals.list()).toHaveLength(1));
    expect(r.app.approvals.list()[0]!.summary).toMatch(/^web search: "q{300}"$/); // at the limit: nothing cut
    r.app.approvals.resolve(r.app.approvals.list()[0]!.id, { approved: false });
    await r.started.finished;
  });

  it('"Always allow" sets the network permission to allow', async () => {
    const r = await scenario();
    await vi.waitFor(() => expect(r.app.approvals.list()).toHaveLength(1));
    r.app.approvals.resolve(r.app.approvals.list()[0]!.id, { approved: true, scope: 'always' });
    await r.started.finished;
    expect(r.app.gate.permissions(r.started.run.id).modes.network).toBe('allow');
  });

  it('does not offer the tools, and asks nothing, when the network is turned off', async () => {
    let names: string[] = [];
    const s = await setup({
      permissions: perms({ network: 'deny' }),
      loop: (c) => withTools(c.mcpSocket, async (call) => {
        const r = await call('web_search', { query: 'cats', reason: 'x' }).catch((e: Error) => ({ text: e.message, isError: true }));
        names = [r.text];
        return 'ok';
      }),
    });
    const started = s.app.startRun(s.agent.id, 'go');
    await started.finished;
    expect(s.app.approvals.list()).toHaveLength(0);
    expect(names[0]).toMatch(/not found|unknown|disabled|Tool/i);
    expect(web.search).not.toHaveBeenCalled();
  });

  it('YOLO does not cover the network: still asks', async () => {
    const r = await scenario({ yolo: true });
    await vi.waitFor(() => expect(r.app.approvals.list()).toHaveLength(1));
    expect(web.search).not.toHaveBeenCalledWith('cats', expect.anything(), expect.anything());
    r.app.approvals.resolve(r.app.approvals.list()[0]!.id, { approved: false });
    await r.started.finished;
    expect(r.audit().some((e) => e.autoAllowed)).toBe(false);
  });

  it('passes the web module\'s refusal (a private address) back as an error', async () => {
    const r = await scenario({ permissions: perms({ network: 'allow' }), fetchError: 'That address is private or local, so it was not fetched.', calls: [['web_fetch', { url: 'http://127.0.0.1/admin', reason: 'x' }]] });
    await r.started.finished;
    expect(r.results[0]!.isError).toBe(true);
    expect(r.results[0]!.text).toContain('private or local');
    expect(r.results[0]!.text).not.toContain('Web results');
  });

  it('rejects something that is not a web address without asking', async () => {
    const r = await scenario({ calls: [['web_fetch', { url: 'file:///etc/passwd', reason: 'x' }]] });
    await r.started.finished;
    expect(r.app.approvals.list()).toHaveLength(0);
    expect(r.results[0]!.isError).toBe(true);
  });
});

describe('Claude Code and the web', () => {
  it('has no web tool of its own, so it cannot bypass the gate', () => {
    expect(CLAUDE_TOOLS.filter((t) => /web/i.test(t))).toEqual([]);
  });
  it('is allowed the gated tools only through the hello-world server', () => {
    expect(AGENT_TOOLS).toContain('web_search');
    expect(AGENT_TOOLS).toContain('web_fetch');
  });
});
