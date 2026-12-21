import { ProviderFailure, type ChatProvider, type StreamChatOptions } from './types.js';
import {
  pinnedRequest,
  type PinnedResponse,
  type ProviderUrlPolicy,
  type Resolver,
} from './ssrf.js';

/**
 * OpenAI-compatible provider (llama.cpp llama-server and anything speaking
 * the same API). Server-side proxy only: credentials and raw provider
 * payloads never reach the browser (INV-04). Errors are normalized without
 * upstream bodies. Every request goes through the SSRF-pinned transport
 * (INV-19): DNS resolved and checked at request time, connection pinned,
 * redirects never followed.
 */
export class LlamaCppProvider implements ChatProvider {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly policy: ProviderUrlPolicy;
  private readonly resolver?: Resolver;

  constructor(opts: {
    baseUrl: string;
    apiKey?: string;
    timeoutMs: number;
    policy: ProviderUrlPolicy;
    resolver?: Resolver;
  }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.apiKey = opts.apiKey || undefined;
    this.timeoutMs = opts.timeoutMs;
    this.policy = opts.policy;
    this.resolver = opts.resolver;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) h['Authorization'] = `Bearer ${this.apiKey}`;
    return h;
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await this.request('/v1/models', { method: 'GET', signal });
    const text = await readAll(res.stream);
    let body: { data?: { id?: unknown }[] } | null = null;
    try {
      body = JSON.parse(text) as { data?: { id?: unknown }[] };
    } catch {
      body = null;
    }
    if (!body || !Array.isArray(body.data)) {
      throw new ProviderFailure('error', 'Provider returned an unexpected model list');
    }
    return body.data
      .map((m) => (typeof m?.id === 'string' ? m.id : null))
      .filter((id): id is string => id !== null);
  }

  async streamChat(opts: StreamChatOptions): Promise<void> {
    const payload: Record<string, unknown> = {
      model: opts.model,
      messages: opts.messages.map((m) => {
        if (m.role === 'tool')
          return { role: m.role, content: m.content, tool_call_id: m.toolCallId };
        return { role: m.role, content: m.content };
      }),
      stream: true,
    };
    if (opts.tools !== undefined && opts.tools.length > 0) {
      payload.tools = opts.tools;
      payload.tool_choice = 'auto';
    }
    const res = await this.request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal: opts.signal,
    });

    // OpenAI-compatible SSE stream: `data: {...}` lines, terminated by `data: [DONE]`.
    const decoder = new TextDecoder();
    let buffer = '';
    const accumulated: Record<number, { id: string; name: string; arguments: string }> = {};
    for await (const value of res.stream) {
      buffer += decoder.decode(value as Buffer, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        let chunk: {
          choices?: {
            delta?: {
              content?: unknown;
              reasoning_content?: unknown;
              tool_calls?: {
                index?: number;
                id?: unknown;
                function?: { name?: unknown; arguments?: unknown };
              }[];
            };
            finish_reason?: unknown;
          }[];
        } | null = null;
        try {
          chunk = JSON.parse(data);
        } catch {
          throw new ProviderFailure('error', 'Provider returned an invalid streaming chunk');
        }
        const choice = chunk?.choices?.[0];
        if (!choice) continue;
        const content = choice.delta?.content;
        const reasoning = choice.delta?.reasoning_content;
        if (typeof content === 'string' && content.length > 0) {
          opts.onChunk({ content });
        }
        if (typeof reasoning === 'string' && reasoning.length > 0) {
          opts.onChunk({ reasoning });
        }
        const calls = choice.delta?.tool_calls;
        if (Array.isArray(calls)) {
          for (const c of calls) {
            const slot = typeof c.index === 'number' ? c.index : 0;
            const acc = (accumulated[slot] ??= {
              id: '',
              name: '',
              arguments: '',
            });
            if (typeof c.id === 'string') acc.id += c.id;
            if (typeof c.function?.name === 'string') acc.name += c.function.name;
            if (typeof c.function?.arguments === 'string') acc.arguments += c.function.arguments;
          }
        }
        if (choice.finish_reason === 'tool_calls') {
          for (const acc of Object.values(accumulated)) {
            if (acc.id !== '' && acc.name !== '') {
              opts.onChunk({ toolCall: { id: acc.id, name: acc.name, arguments: acc.arguments } });
            }
          }
          return; // this stream round ends; the caller loops with the results
        }
      }
    }
    // Stream ended without [DONE]; treat as complete (some builds omit it).
  }

  private async request(
    path: string,
    init: { method: string; body?: string; signal?: AbortSignal },
  ): Promise<PinnedResponse> {
    let res: PinnedResponse;
    try {
      res = await pinnedRequest(
        `${this.baseUrl}${path}`,
        {
          method: init.method,
          headers: this.headers(),
          body: init.body,
          signal: init.signal,
        },
        this.policy,
        this.resolver,
      );
    } catch (err) {
      if (init.signal?.aborted) throw new ProviderFailure('timeout', 'Provider request aborted');
      throw err;
    }
    if (res.status < 200 || res.status >= 300) {
      // Never include the upstream body (INV-04).
      if (res.status === 404) {
        throw new ProviderFailure('error', 'Provider does not know this resource');
      }
      throw new ProviderFailure('error', `Provider request failed (${res.status})`);
    }
    return res;
  }
}

function readAll(stream: AsyncIterable<Buffer>, capBytes = 2 * 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  return (async () => {
    for await (const c of stream) {
      total += (c as Buffer).length;
      // Phase 12: provider response size cap — a hostile/huge model list or
      // tokenize response is a normalized provider failure, never unbounded
      // buffering.
      if (total > capBytes) {
        throw new ProviderFailure('error', 'Provider response exceeded the size cap');
      }
      chunks.push(c as Buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
  })();
}
