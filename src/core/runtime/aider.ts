import fs from 'node:fs';
import path from 'node:path';
import { git } from '../workspace/git';
import { findBinary, installFolders } from './install';
import { SandboxedCli } from './process';
import type { RuntimeAdapter, RuntimeCapabilities, RuntimeContext, RuntimeEvent } from './types';

/** Files in the project that could change how Aider runs, such as where it sends the API key. */
const HIDDEN = ['.aider.conf.yml', '.aider.model.settings.yml', '.aider.model.metadata.json', '.env'];

export function aiderModel(c: Pick<RuntimeContext, 'provider' | 'model' | 'baseUrl'>): string {
  return `${c.baseUrl ? 'openai' : c.provider}/${c.model}`;
}
export function aiderArgs(c: RuntimeContext): string[] {
  return [
    `--model=${aiderModel(c)}`, '--message-file=/dev/stdin', '--yes-always',
    // Nothing that runs commands, commits, or goes online beyond the model.
    '--no-suggest-shell-commands', '--no-auto-lint', '--no-auto-test', '--no-auto-commits', '--no-dirty-commits', '--no-detect-urls',
    '--no-check-update', '--no-notifications', '--load=/dev/null', '--env-file=/dev/null', '--disable-playwright', '--analytics-disable',
    '--no-gitignore', '--no-pretty', '--no-stream', '--no-fancy-input', '--no-show-release-notes', '--no-show-model-warnings',
    '--chat-history-file=/tmp/chat.md', '--input-history-file=/tmp/input',
  ];
}

/** Aider edits files itself, without asking, so it only runs where that has been allowed. */
export class AiderRuntime implements RuntimeAdapter {
  private cli = new SandboxedCli();

  capabilities(): RuntimeCapabilities {
    return {
      label: 'Aider', mcp: false, resume: false, requires: ['read_files', 'write_files', 'read_default_branch'], providers: 'any', needsFileTools: false,
      notes: [
        'Aider edits files without asking first, and each run starts a new conversation.',
        ...(findBinary('aider') ? [] : ['Aider is not installed. See aider.chat for how to install it.']),
      ],
    };
  }
  run(task: string, c: RuntimeContext) { return this.start(task, c); }
  resume(_sessionId: string, message: string, c: RuntimeContext) { return this.start(message, c); }
  cancel(): void { this.cli.cancel(); }

  private async *start(task: string, c: RuntimeContext): AsyncGenerator<RuntimeEvent> {
    const binary = findBinary('aider');
    if (!binary) throw new Error('Aider is not installed. See aider.chat for how to install it.');
    const common = (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: c.worktree })).trim();
    const env: Record<string, string> = c.baseUrl ? { OPENAI_API_BASE: c.baseUrl, OPENAI_API_KEY: c.apiKey ?? 'none' }
      : c.apiKey ? { [`${c.provider.toUpperCase()}_API_KEY`]: c.apiKey } : {};
    const hidden = HIDDEN.map((f) => path.join(c.worktree, f)).filter((f) => fs.existsSync(f));

    const lines = this.cli.lines({
      worktree: c.worktree, env, files: [], binds: [], hidden,
      roBinds: [...installFolders(binary).map((p): [string, string] => [p, p]), [common, common]],
    }, [binary, ...aiderArgs(c)], `${c.systemPrompt}\n\n${task}`);

    const output: string[] = [];
    for (;;) {
      const { value, done } = await lines.next();
      if (done) {
        const text = output.join('\n').trim();
        const usage = parseAiderUsage(text, c);
        if (text) yield { type: 'text', text };
        if (usage) yield { type: 'usage', usage };
        const failed = this.cli.cancelled ? 'Cancelled.' : value.code !== 0 ? value.stderr || `Aider exited (${value.code}).` : /^litellm\.\w*Error.*/m.exec(text)?.[0];
        yield failed ? { type: 'done', ok: false, output: text, error: failed } : { type: 'done', ok: true, output: text };
        return;
      }
      output.push(value);
    }
  }
}

/** From lines like "Tokens: 4.2k sent, 1.1k cache hit, 310 received. Cost: $0.02 message, $0.05 session." */
export function parseAiderUsage(text: string, c: Pick<RuntimeContext, 'model' | 'baseUrl' | 'free'>) {
  const num = (s?: string) => (s ? Math.round(parseFloat(s.replaceAll(',', '')) * (/k$/i.test(s) ? 1000 : /m$/i.test(s) ? 1e6 : 1)) : 0);
  let sent = 0, received = 0, cached = 0, seen = false;
  for (const m of text.matchAll(/^Tokens: ([\d.,]+[kM]?) sent,(?: [\d.,]+[kM]? cache write,)?(?: ([\d.,]+[kM]?) cache hit,)? ([\d.,]+[kM]?) received\./gm)) {
    seen = true;
    sent += num(m[1]); cached += num(m[2]); received += num(m[3]);
  }
  const cost = [...text.matchAll(/\$([\d.]+) session\./g)].at(-1)?.[1];
  return seen ? { model: c.model, inputTokens: Math.max(0, sent - cached), cachedTokens: cached, outputTokens: received, costUsd: c.baseUrl && c.free ? 0 : cost ? Number(cost) : null } : null;
}
