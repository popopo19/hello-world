import http from 'node:http';
import https from 'node:https';
import Anthropic from '@anthropic-ai/sdk';
import type { Usage } from '../../shared/types';
import { isLoopbackUrl } from '../settings';

export interface ToolDef { name: string; description: string; schema: Record<string, unknown> }
/** input is null if the model wrote something that is not JSON. */
export interface ToolCall { id: string; name: string; input: Record<string, unknown> | null }
export interface ToolOutcome { id: string; output: string; isError: boolean }
export interface Turn { text: string; calls: ToolCall[]; usage: Usage }
export interface ModelConfig { provider: string; model: string; apiKey?: string; baseUrl?: string; free?: boolean }

/** A conversation with a model. Its messages are plain JSON, so they can be saved. */
export interface Chat {
  messages: any[];
  /** Call after restoring messages from a conversation with different instructions or tools. */
  forgetReasoning(): void;
  addUser(text: string): void;
  addResults(results: ToolOutcome[]): void;
  /** Calls in the last message that never got a result. */
  unanswered(): string[];
  step(signal: AbortSignal): Promise<Turn>;
}

const BASE: Record<string, string> = { openai: 'https://api.openai.com/v1', openrouter: 'https://openrouter.ai/api/v1' };
const CLAUDE: Record<string, string> = {
  fable: 'claude-fable-5-2', opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5',
};

export function createChat(c: ModelConfig, system: string, tools: ToolDef[]): Chat {
  if (c.provider === 'anthropic') return new AnthropicChat(c, system, tools);
  const baseUrl = c.baseUrl ?? BASE[c.provider];
  if (!baseUrl) throw new Error(`Unknown model provider "${c.provider}". Check Settings.`);
  if (c.free && !isLoopbackUrl(baseUrl)) throw new Error(`"${c.provider}" is marked free / runs on this computer, but ${baseUrl} is not on this computer. Fix it in Settings.`);
  if (!c.baseUrl && !c.apiKey) throw new Error(`Add your ${c.provider} API key in Settings.`);
  return new OpenAiChat({ ...c, baseUrl }, system, tools);
}

class AnthropicChat implements Chat {
  messages: Anthropic.MessageParam[] = [];
  private client: Anthropic;
  constructor(private c: ModelConfig, private system: string, private tools: ToolDef[]) {
    if (!c.apiKey) throw new Error('Add your Anthropic API key in Settings. (A Claude subscription only works with the Claude Code runtime.)');
    this.client = new Anthropic({ apiKey: c.apiKey, ...(c.baseUrl ? { baseURL: c.baseUrl } : {}) });
  }
  addUser(text: string) { this.messages.push({ role: 'user', content: text }); }
  addResults(results: ToolOutcome[]) {
    this.messages.push({ role: 'user', content: results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.output || '(no output)', is_error: r.isError })) });
  }
  forgetReasoning() {
    // Thinking blocks are only valid in the exact conversation that produced them.
    for (const m of this.messages) {
      if (Array.isArray(m.content)) m.content = m.content.filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking');
    }
    this.messages = this.messages.filter((m) => m.content.length);
  }
  unanswered() {
    const last = this.messages.at(-1);
    return last?.role === 'assistant' && Array.isArray(last.content) ? last.content.flatMap((b) => (b.type === 'tool_use' ? [b.id] : [])) : [];
  }
  async step(signal: AbortSignal): Promise<Turn> {
    let r: Anthropic.Message;
    try {
      r = await this.client.messages.stream({
        model: CLAUDE[this.c.model] ?? this.c.model, max_tokens: 64_000, system: this.system, messages: this.messages,
        cache_control: { type: 'ephemeral' },
        ...(this.tools.length ? { tools: this.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema as Anthropic.Tool.InputSchema })) } : {}),
      }, { signal }).finalMessage();
    } catch (e) {
      if (e instanceof Anthropic.APIUserAbortError) throw new Error('Cancelled.');
      if (e instanceof Anthropic.AuthenticationError) throw new Error('Anthropic rejected the API key. Check it in Settings.');
      if (e instanceof Anthropic.RateLimitError) throw new Error(`Anthropic is rate limiting you: ${e.message}`);
      if (e instanceof Anthropic.APIConnectionError) throw new Error(`Could not reach Anthropic: ${e.message}`);
      if (e instanceof Anthropic.APIError) throw new Error(`Anthropic error: ${e.message}`);
      throw e;
    }
    if (r.stop_reason === 'refusal') throw new Error(`The model declined this request${r.stop_details?.explanation ? `: ${r.stop_details.explanation}` : '.'}`);
    if (r.stop_reason === 'max_tokens' || r.stop_reason === 'model_context_window_exceeded') throw new Error('The model ran out of room for its answer.');
    this.messages.push({ role: 'assistant', content: r.content });
    return {
      text: r.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n'),
      calls: r.content.flatMap((b) => (b.type === 'tool_use' ? [{ id: b.id, name: b.name, input: b.input as Record<string, unknown> }] : [])),
      usage: {
        model: r.model, costUsd: null, outputTokens: r.usage.output_tokens, cachedTokens: r.usage.cache_read_input_tokens ?? 0,
        inputTokens: r.usage.input_tokens + (r.usage.cache_creation_input_tokens ?? 0),
      },
    };
  }
}

/** OpenAI, OpenRouter, and anything that speaks the same language: Ollama, LM Studio, vLLM. */
class OpenAiChat implements Chat {
  messages: any[] = [];
  constructor(private c: ModelConfig & { baseUrl: string }, private system: string, private tools: ToolDef[]) {}
  addUser(text: string) { this.messages.push({ role: 'user', content: text }); }
  addResults(results: ToolOutcome[]) {
    for (const r of results) this.messages.push({ role: 'tool', tool_call_id: r.id, content: r.isError ? `Error: ${r.output}` : r.output || '(no output)' });
  }
  forgetReasoning() {}
  unanswered() {
    const last = this.messages.findLastIndex((m) => m.role === 'assistant');
    const answered = new Set(this.messages.slice(last + 1).map((m) => m.tool_call_id));
    return (this.messages[last]?.tool_calls ?? []).map((t: any) => t.id).filter((id: string) => !answered.has(id));
  }
  async step(signal: AbortSignal): Promise<Turn> {
    const r = await postJson(`${this.c.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      model: this.c.model, messages: [{ role: 'system', content: this.system }, ...this.messages],
      ...(this.tools.length ? { tools: this.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } })) } : {}),
    }, this.c.apiKey, signal);
    const choice = r?.choices?.[0];
    if (!choice?.message) throw new Error(`The model server sent no answer${r?.error?.message ? `: ${r.error.message}` : '.'}`);
    if (choice.finish_reason === 'length') throw new Error('The model ran out of room for its answer.');
    const { content, tool_calls } = choice.message;
    this.messages.push({ role: 'assistant', content: content ?? null, ...(tool_calls?.length ? { tool_calls } : {}) });
    const cached = r.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    return {
      text: content ?? '',
      calls: (tool_calls ?? []).map((t: any): ToolCall => ({ id: t.id, name: t.function?.name, input: parseObject(t.function?.arguments) })),
      usage: {
        model: this.c.model, inputTokens: (r.usage?.prompt_tokens ?? 0) - cached, cachedTokens: cached, outputTokens: r.usage?.completion_tokens ?? 0,
        // Only a server marked free costs nothing; any other price is unknown. OpenRouter says what it charged.
        costUsd: typeof r.usage?.cost === 'number' ? r.usage.cost : this.c.free && !(this.c.provider in BASE) ? 0 : null,
      },
    };
  }
}

function parseObject(s: unknown): Record<string, unknown> | null {
  if (s === '' || s === undefined) return {};
  try {
    const v = typeof s === 'string' ? JSON.parse(s) : s;
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

/** Not fetch: its five-minute limit is too short for a slow model on your own machine. */
function postJson(url: string, body: unknown, apiKey: string | undefined, signal: AbortSignal): Promise<any> {
  const where = new URL(url).host;
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('https:') ? https : http).request(url, {
      method: 'POST', signal, headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (d) => (text += d));
      res.on('error', reject);
      res.on('end', () => {
        let json: any;
        try { json = JSON.parse(text); } catch { /* reported below */ }
        const status = res.statusCode ?? 0;
        if (status >= 200 && status < 300 && json) return resolve(json);
        const detail = json?.error?.message ?? (typeof json?.error === 'string' ? json.error : text.slice(0, 300));
        reject(new Error(status === 401 ? `${where} rejected the API key. Check it in Settings.`
          : status === 429 ? `${where} is rate limiting you: ${detail}` : `${where} error ${status}: ${detail}`));
      });
    });
    req.on('error', (e) => reject(new Error(signal.aborted ? 'Cancelled.' : `Could not reach ${where}: ${e.message || (e as NodeJS.ErrnoException).code}. Is it running?`)));
    req.end(JSON.stringify(body));
  });
}
