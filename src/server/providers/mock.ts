import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/**
 * Deterministic in-process OpenAI-compatible provider used by tests and by
 * `npm run verify`. It speaks the shapes llama-server is expected to speak
 * (see docs/provider-notes.md): /v1/models, and streaming /v1/chat/completions
 * with `data: {...}` chunks and a `data: [DONE]` terminator.
 *
 * Scripted behavior is controlled per-test through `behaviors`.
 */
export interface MockProviderOptions {
  models?: string[];
  /** Chunks streamed for a successful completion, in order. */
  script?: Array<{
    content?: string;
    reasoning?: string;
    delayMs?: number;
    /** Phase 16: a tool call step — the mock emits tool_calls + finish. */
    toolCall?: { id: string; name: string; arguments: string };
  }>;
  /** Overrides everything: called for /v1/chat/completions. */
  onRequest?: (req: IncomingMessage, res: ServerResponse, body: unknown) => void;
  /** Overrides GET /v1/models (bad shapes, redirects, …). */
  onModelsRequest?: (req: IncomingMessage, res: ServerResponse) => void;
}

export interface MockProvider {
  server: Server;
  port: number;
  baseUrl: string;
  requests: Array<{
    method: string;
    url: string;
    headers: Record<string, string | string[] | undefined>;
    body: unknown;
  }>;
  close(): Promise<void>;
}

export async function startMockProvider(opts: MockProviderOptions = {}): Promise<MockProvider> {
  const models = opts.models ?? ['mock-model-a', 'mock-model-b'];
  const script = opts.script ?? [
    { reasoning: 'thinking about it', delayMs: 2 },
    { content: 'Hello', delayMs: 2 },
    { content: ' world', delayMs: 2 },
  ];

  const requests: MockProvider['requests'] = [];

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      let body: unknown = null;
      try {
        body = bodyText ? JSON.parse(bodyText) : null;
      } catch {
        body = bodyText;
      }
      requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });

      // Scripted override applies to the streaming endpoint only; model
      // listing always works so generation creation can proceed.
      if (opts.onRequest && req.method === 'POST' && req.url === '/v1/chat/completions') {
        opts.onRequest(req, res, body);
        return;
      }

      if (req.method === 'GET' && req.url === '/v1/models' && opts.onModelsRequest) {
        opts.onModelsRequest(req, res);
        return;
      }

      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
        return;
      }

      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const requestedModel = (body as { model?: string } | null)?.model;
        if (!requestedModel || !models.includes(requestedModel)) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({ error: { message: `model "${String(requestedModel)}" not found` } }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const emit = (payload: object) => {
          res.write(
            `data: ${JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: payload, finish_reason: null }] })}\n\n`,
          );
        };
        emit({ role: 'assistant', content: '' });
        let i = 0;
        const pump = () => {
          if (i >= script.length) {
            res.write(
              `data: ${JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
            );
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          const step = script[i++];
          if (!step) {
            res.write(
              `data: ${JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
            );
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          if (step.toolCall !== undefined) {
            emit({
              tool_calls: [
                { index: 0, id: step.toolCall.id, type: 'function', function: step.toolCall },
              ],
            });
            res.write(
              `data: ${JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
            );
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          const delta: { content?: string; reasoning_content?: string } = {};
          if (step.content !== undefined) delta.content = step.content;
          if (step.reasoning !== undefined) delta.reasoning_content = step.reasoning;
          emit(delta);
          setTimeout(pump, step.delayMs ?? 2);
        };
        pump();
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
