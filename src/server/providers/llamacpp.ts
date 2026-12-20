import { ProviderFailure, type ChatProvider, type StreamChatOptions } from './types.js';

/**
 * llama.cpp provider (llama-server, OpenAI-compatible API).
 * Server-side proxy only: credentials and raw provider payloads never reach
 * the browser (INV-04). Errors are normalized without upstream bodies.
 */
export class LlamaCppProvider implements ChatProvider {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;

  constructor(opts: { baseUrl: string; apiKey?: string; timeoutMs: number }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.apiKey = opts.apiKey || undefined;
    this.timeoutMs = opts.timeoutMs;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) h['Authorization'] = `Bearer ${this.apiKey}`;
    return h;
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await this.request('/v1/models', { method: 'GET', signal });
    const body = (await res.json().catch(() => null)) as { data?: { id?: unknown }[] } | null;
    if (!body || !Array.isArray(body.data)) {
      throw new ProviderFailure('error', 'Provider returned an unexpected model list');
    }
    return body.data
      .map((m) => (typeof m?.id === 'string' ? m.id : null))
      .filter((id): id is string => id !== null);
  }

  async streamChat(opts: StreamChatOptions): Promise<void> {
    const payload = {
      model: opts.model,
      messages: opts.messages.map((m) => ({ role: m.role, content: m.content })),
      stream: true,
    };
    const res = await this.request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal: opts.signal,
    });

    // OpenAI-compatible SSE stream: `data: {...}` lines, terminated by `data: [DONE]`.
    const reader = res.body?.getReader();
    if (!reader) throw new ProviderFailure('error', 'Provider returned no response body');
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        let chunk: {
          choices?: {
            delta?: { content?: unknown; reasoning_content?: unknown };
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
      }
    }
    // Stream ended without [DONE]; treat as complete (some builds omit it).
  }

  private async request(
    path: string,
    init: { method: string; body?: string; signal?: AbortSignal },
  ): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method: init.method,
        headers: this.headers(),
        body: init.body,
        signal: init.signal,
      });
    } catch {
      if (init.signal?.aborted) throw new ProviderFailure('timeout', 'Provider request aborted');
      throw new ProviderFailure('unavailable', 'Provider endpoint unreachable');
    }
    if (!res.ok) {
      // Never include the upstream body (INV-04).
      if (res.status === 404) {
        throw new ProviderFailure('error', 'Provider does not know this resource');
      }
      throw new ProviderFailure('error', `Provider request failed (${res.status})`);
    }
    return res;
  }
}
