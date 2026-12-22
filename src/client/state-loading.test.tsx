// @vitest-environment jsdom
/**
 * Phase 8 behavior tests: concurrent cold start, request lifecycle
 * (INV-23: supersession, dedup, abort, stale rejection), optimistic
 * updates, session expiry mid-use, error boundaries, and empty states.
 * Requests are controllable deferreds — tests assert behavior and order,
 * never that a fetch merely happened.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from './App';
import { ErrorBoundary } from './ErrorBoundary';
import { clearResourceCache } from './resource';

/* ---------- fixtures ---------- */

if (typeof globalThis.requestAnimationFrame === 'undefined') {
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
    setTimeout(() => cb(Date.now()), 0) as unknown as number) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) =>
    clearTimeout(id as unknown as ReturnType<typeof setTimeout>)) as typeof cancelAnimationFrame;
}
if (typeof window.matchMedia !== 'function') {
  window.matchMedia = ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

class FakeEventSource {
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];
  url: string;
  readyState = 0;
  closed = false;
  private listeners = new Map<string, Array<(e: { data: string }) => void>>();
  onerror: ((ev?: unknown) => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (e: { data: string }) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
  fire(type: string, data: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn({ data: JSON.stringify(data) });
  }
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface DeferredRoute {
  calls: number;
  respond: (
    url: string,
    method: string,
    body: string | undefined,
    call: number,
  ) => Promise<Response>;
}

const originalFetch = globalThis.fetch;
const originalEventSource: typeof EventSource | undefined = globalThis.EventSource;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const AUTHED_SESSION = {
  authenticated: true,
  user: { id: 'u1', username: 'alice', role: 'user' as const, status: 'active' },
  csrfToken: 'csrf-1',
};

const MODELS = {
  groups: [
    {
      providerId: 'p1',
      name: 'Provider one',
      status: 'available' as const,
      stale: false,
      models: ['m1'],
    },
  ],
};

function convo(id: string, title: string) {
  return {
    id,
    title,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    messageCount: 2,
    malformed: false,
  };
}

/** A mock server whose routes can be deferred, re-ordered, and forced 401. */
class MockServer {
  calls: Array<{ url: string; method: string; body?: string; signal?: AbortSignal }> = [];
  private routes = new Map<string, DeferredRoute>();

  on(url: string, fn: DeferredRoute['respond']): void {
    this.routes.set(url, { calls: 0, respond: fn });
  }

  /** Makes the next response for a route resolve the deferred by hand. */
  defer(url: string): {
    promise: Promise<Response>;
    resolve: (r: Response) => void;
    reject: (e: unknown) => void;
  } {
    const d = deferred<Response>();
    this.on(url, async () => d.promise);
    return d;
  }

  fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    this.calls.push({
      url,
      method,
      body: typeof init?.body === 'string' ? init.body : undefined,
      signal: init?.signal ?? undefined,
    });
    const route = this.routes.get(`${method} ${url}`);
    if (!route) return Promise.reject(new Error(`unexpected fetch: ${method} ${url}`));
    route.calls += 1;
    return route.respond(url, method, this.calls.at(-1)?.body, route.calls);
  };

  callCount(url: string, method = 'GET'): number {
    return this.calls.filter((c) => c.url === url && c.method === method).length;
  }
}

/** Wires the standard authed server: one conversation "c1" ("Test chat"). */
function standardServer(): MockServer {
  const server = new MockServer();
  server.on('GET /api/auth/session', async () => json(AUTHED_SESSION));
  server.on('GET /api/models', async () => json(MODELS));
  server.on('GET /api/conversations', async () =>
    json({ conversations: [convo('c1', 'Test chat')] }),
  );
  server.on('GET /api/conversations/c1', async () =>
    json({
      messages: [
        { id: 'm0', role: 'user' as const, content: 'hello' },
        { id: 'm1', role: 'assistant' as const, content: 'hi', status: 'complete' },
      ],
      malformed: false,
    }),
  );
  server.on('POST /api/generations', async () =>
    json({ generationId: 'g1', assistantMessageId: 'am1', userMessageId: 'um1' }, 202),
  );
  return server;
}

async function openChat(): Promise<HTMLTextAreaElement> {
  const row = await screen.findByRole('button', { name: /test chat/i });
  fireEvent.click(row);
  await waitFor(() => {
    expect(screen.getByRole('heading', { name: 'Test chat' })).toBeTruthy();
  });
  return screen.getByLabelText('Message') as HTMLTextAreaElement;
}

beforeEach(() => {
  clearResourceCache();
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  if (originalEventSource === undefined) {
    delete (globalThis as Record<string, unknown>).EventSource;
  } else {
    globalThis.EventSource = originalEventSource;
  }
  vi.restoreAllMocks();
});

/* ---------- tests ---------- */

describe('concurrent cold start (Phase 8)', () => {
  it('session, models, and the conversation list all start before any resolves', async () => {
    const server = standardServer();
    const session = server.defer('GET /api/auth/session');
    const models = server.defer('GET /api/models');
    const list = server.defer('GET /api/conversations');
    globalThis.fetch = server.fetch;

    render(<App />);

    // All three requests are in flight simultaneously — none gated on the
    // session check.
    await waitFor(() => {
      expect(server.callCount('/api/auth/session')).toBe(1);
      expect(server.callCount('/api/models')).toBeGreaterThanOrEqual(1);
      expect(server.callCount('/api/conversations')).toBeGreaterThanOrEqual(1);
    });

    // The neutral frame paints while unknown — no login flash.
    expect(screen.queryByRole('button', { name: /^sign in$/i })).toBeNull();

    session.resolve(json(AUTHED_SESSION));
    await waitFor(() => {
      expect(screen.getByText('alice')).toBeTruthy();
    });
    // Data arrives as its own response lands; render-as-you-fetch.
    models.resolve(json(MODELS));
    list.resolve(json({ conversations: [convo('c1', 'Test chat')] }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /test chat/i })).toBeTruthy();
    });
  });

  it('a 401 from the racing requests is discarded: no error paint, no data paint', async () => {
    const server = new MockServer();
    server.on('GET /api/auth/session', async () => json({ authenticated: false }));
    server.on('GET /api/models', async () =>
      json({ error: { code: 'UNAUTHENTICATED', message: 'Log in to continue' } }, 401),
    );
    server.on('GET /api/conversations', async () =>
      json({ error: { code: 'UNAUTHENTICATED', message: 'Log in to continue' } }, 401),
    );
    globalThis.fetch = server.fetch;

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^sign in$/i })).toBeTruthy();
    });
    // No request failures surfaced as UI errors.
    expect(screen.queryByText(/log in to continue/i)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('request lifecycle (INV-23)', () => {
  it('a reordered response resolving last never wins the transcript', async () => {
    const server = new MockServer();
    server.on('GET /api/auth/session', async () => json(AUTHED_SESSION));
    server.on('GET /api/models', async () => json(MODELS));
    server.on('GET /api/conversations', async () =>
      json({ conversations: [convo('c1', 'Test chat'), convo('c2', 'Second chat')] }),
    );
    // Conversation A is slow; conversation B is fast.
    const slowA = deferred<Response>();
    server.on('GET /api/conversations/c1', async () => slowA.promise);
    server.on('GET /api/conversations/c2', async () =>
      json({
        messages: [{ id: 'b0', role: 'user' as const, content: 'from B' }],
        malformed: false,
      }),
    );
    globalThis.fetch = server.fetch;

    render(<App />);
    const first = await screen.findByRole('button', { name: /test chat/i });
    fireEvent.click(first);
    await waitFor(() => {
      expect(server.callCount('/api/conversations/c1')).toBe(1);
    });
    // Switch to B before A resolves.
    fireEvent.click(screen.getByRole('button', { name: /second chat/i }));
    await waitFor(() => {
      expect(screen.getByText('from B')).toBeTruthy();
    });
    // A resolves LAST with different content — it must never paint.
    slowA.resolve(
      json({
        messages: [{ id: 'a0', role: 'user' as const, content: 'from A' }],
        malformed: false,
      }),
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText('from A')).toBeNull();
    expect(screen.getByText('from B')).toBeTruthy();
  });

  it('a stale same-path response resolving last never overwrites the reload (INV-23)', async () => {
    const server = new MockServer();
    server.on('GET /api/auth/session', async () => json(AUTHED_SESSION));
    server.on('GET /api/models', async () => json(MODELS));
    server.on('PATCH /api/conversations/c1', async () => json({ id: 'c1', title: 'x' }));
    // The mount fetch resolves on the standard route; the deferral swaps in
    // AFTER the row paints, gating the renames' reloads. Two renames: the
    // first reload is gated by hand, the second resolves fast. The gated
    // gen-2 resolves LAST with the stale title; its write must be rejected
    // (INV-23).
    server.on('GET /api/conversations', async () =>
      json({ conversations: [convo('c1', 'Test chat')] }),
    );
    globalThis.fetch = server.fetch;

    render(<App />);
    const row = await screen.findByRole('button', { name: /test chat/i });
    server.on('GET /api/conversations/c1', async () => json({ messages: [], malformed: false }));
    fireEvent.click(row);
    await screen.findByRole('button', { name: 'Conversation Actions' });
    const openRename = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Conversation Actions' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    };
    const firstReload = server.defer('GET /api/conversations');
    fireEvent.pointerEnter(row);
    openRename();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Slow rename' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    // Rename again immediately: its reload (gen 3) swaps the route's deferred.
    const row2 = document.querySelector('.convo-open') as HTMLElement;
    fireEvent.pointerEnter(row2);
    openRename();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Fast rename' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const secondReload = server.defer('GET /api/conversations');
    secondReload.resolve(json({ conversations: [convo('c1', 'Fast rename')] }));
    await waitFor(() => {
      expect(screen.getAllByText('Fast rename').length).toBeGreaterThan(0);
    });
    // The gated gen-2 resolves LAST with the stale title — never wins.
    fireEvent.pointerLeave(row2);
    fireEvent.blur(row2);
    firstReload.resolve(json({ conversations: [convo('c1', 'Slow rename')] }));
    await new Promise((r) => setTimeout(r, 80));
    expect(screen.queryByText('Slow rename')).toBeNull();
    expect(screen.getAllByText('Fast rename').length).toBeGreaterThan(0);
  });

  it('rapid conversation switching paints only the last target', async () => {
    const server = new MockServer();
    server.on('GET /api/auth/session', async () => json(AUTHED_SESSION));
    server.on('GET /api/models', async () => json(MODELS));
    server.on('GET /api/conversations', async () =>
      json({ conversations: [convo('c1', 'Test chat'), convo('c2', 'Second chat')] }),
    );
    server.on('GET /api/conversations/c1', async () => {
      await new Promise((r) => setTimeout(r, 60));
      return json({
        messages: [{ id: 'a0', role: 'user' as const, content: 'content of one' }],
        malformed: false,
      });
    });
    server.on('GET /api/conversations/c2', async () => {
      await new Promise((r) => setTimeout(r, 10));
      return json({
        messages: [{ id: 'b0', role: 'user' as const, content: 'content of two' }],
        malformed: false,
      });
    });
    globalThis.fetch = server.fetch;

    render(<App />);
    const first = await screen.findByRole('button', { name: /test chat/i });
    const second = screen.getByRole('button', { name: /second chat/i });
    // Fire rapidly with no awaits between.
    fireEvent.click(first);
    fireEvent.click(second);
    fireEvent.click(first);
    fireEvent.click(second);
    await waitFor(() => {
      expect(screen.getByText('content of two')).toBeTruthy();
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(screen.queryByText('content of one')).toBeNull();
    expect(screen.getByText('content of two')).toBeTruthy();
  });

  it('superseded conversation requests are aborted', async () => {
    const server = new MockServer();
    server.on('GET /api/auth/session', async () => json(AUTHED_SESSION));
    server.on('GET /api/models', async () => json(MODELS));
    server.on('GET /api/conversations', async () =>
      json({ conversations: [convo('c1', 'Test chat'), convo('c2', 'Second chat')] }),
    );
    server.on('GET /api/conversations/c1', async () =>
      json({ messages: [{ id: 'a0', role: 'user' as const, content: 'one' }], malformed: false }),
    );
    server.on('GET /api/conversations/c2', async () =>
      json({ messages: [{ id: 'b0', role: 'user' as const, content: 'two' }], malformed: false }),
    );
    globalThis.fetch = server.fetch;

    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: /test chat/i }));
    await waitFor(() => {
      expect(screen.getByText('one')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: /second chat/i }));
    await waitFor(() => {
      expect(screen.getByText('two')).toBeTruthy();
    });
    // The superseded request for c1 was aborted by the switch.
    const c1 = server.calls.filter((c) => c.url === '/api/conversations/c1');
    expect(c1.length).toBeGreaterThanOrEqual(1);
    expect(c1.at(-1)?.signal?.aborted).toBe(true);
  });

  it('Strict Mode double-mounting never duplicates a mutation', async () => {
    const server = standardServer();
    globalThis.fetch = vi.fn(server.fetch) as unknown as typeof fetch;

    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    const textarea = await openChat();

    fireEvent.change(textarea, { target: { value: 'only once' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => {
      expect(server.callCount('/api/generations', 'POST')).toBe(1);
    });
    // And the user message is painted exactly once (optimistic + reconcile).
    await waitFor(() => {
      expect(screen.getAllByText('only once').length).toBe(1);
    });
  });
});

describe('optimistic user message (Phase 8)', () => {
  it('paints immediately, reconciles to the server id exactly once', async () => {
    const server = standardServer();
    let persisted = false;
    server.on('GET /api/conversations/c1', async () =>
      json({
        messages: [
          { id: 'm0', role: 'user' as const, content: 'hello' },
          { id: 'm1', role: 'assistant' as const, content: 'hi', status: 'complete' },
          ...(persisted ? [{ id: 'um1', role: 'user' as const, content: 'sent text' }] : []),
        ],
        malformed: false,
      }),
    );
    globalThis.fetch = server.fetch;

    render(<App />);
    const textarea = await openChat();
    fireEvent.change(textarea, { target: { value: 'sent text' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    // Painted immediately — before any server round trip could return.
    expect(screen.getByText('sent text')).toBeTruthy();
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('');

    // The 202 reconciles the id; the durable copy arrives via reload and the
    // optimistic entry retires — one painted copy, never two.
    persisted = true;
    await waitFor(() => {
      expect(FakeEventSource.instances.length).toBeGreaterThan(0);
    });
    FakeEventSource.instances.at(-1)!.fire('done', { state: 'completed' });
    await waitFor(() => {
      expect(screen.getAllByText('sent text').length).toBe(1);
    });
  });

  it('rolls back with the draft and an error when the send fails', async () => {
    const server = standardServer();
    server.on('POST /api/generations', async () =>
      json(
        { error: { code: 'PROVIDER_UNAVAILABLE', message: 'The provider is unreachable' } },
        503,
      ),
    );
    globalThis.fetch = server.fetch;

    render(<App />);
    const textarea = await openChat();
    fireEvent.change(textarea, { target: { value: 'doomed draft' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(screen.getByText('doomed draft')).toBeTruthy();

    await waitFor(() => {
      // Rolled back: the failed text never became a durable-looking bubble,
      // and the draft is back in the composer.
      const bubbles = Array.from(document.querySelectorAll<HTMLElement>('.msg-user .bubble'));
      expect(bubbles.every((b) => !b.textContent?.includes('doomed draft'))).toBe(true);
      expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('doomed draft');
    });
    expect(document.querySelector('.toast.error')?.textContent).toMatch(/provider is unreachable/i);
  });
});

describe('session expiry mid-use (Phase 8)', () => {
  it('any 401 shows the login screen once, keeps draft and conversation, returns after re-login', async () => {
    const server = new MockServer();
    server.on('GET /api/auth/session', async () => json(AUTHED_SESSION));
    server.on('GET /api/models', async () => json(MODELS));
    server.on('GET /api/conversations', async () =>
      json({ conversations: [convo('c1', 'Test chat'), convo('c2', 'Second chat')] }),
    );
    let expired = false;
    server.on('GET /api/conversations/c1', async () =>
      json({
        messages: [{ id: 'm0', role: 'user' as const, content: 'hello before expiry' }],
        malformed: false,
      }),
    );
    server.on('GET /api/conversations/c2', async () => {
      if (expired) {
        return json({ error: { code: 'UNAUTHENTICATED', message: 'Log in to continue' } }, 401);
      }
      return json({
        messages: [{ id: 'b0', role: 'user' as const, content: 'after re-login' }],
        malformed: false,
      });
    });
    server.on('POST /api/auth/login', async () =>
      json({
        user: { id: 'u1', username: 'alice', role: 'user' as const, status: 'active' },
        csrfToken: 'csrf-2',
      }),
    );
    globalThis.fetch = server.fetch;

    render(<App />);
    const textarea = await openChat();
    await screen.findByText('hello before expiry');
    fireEvent.change(textarea, { target: { value: 'unsent draft' } });

    // The session dies mid-use: opening the other conversation 401s, and
    // the app moves to the login screen with the draft preserved.
    expired = true;
    fireEvent.click(screen.getByRole('button', { name: /second chat/i }));

    // The 401 moved the app to the login screen (draft preserved in memory).
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^sign in$/i })).toBeTruthy();
    });
    expect(screen.queryByText('hello before expiry')).toBeNull(); // authed data dropped

    // Re-login.
    expired = false;
    server.on('GET /api/conversations', async () =>
      json({ conversations: [convo('c1', 'Test chat'), convo('c2', 'Second chat')] }),
    );
    (screen.getByLabelText(/username/i) as HTMLInputElement).value = 'alice';
    (screen.getByLabelText(/password/i) as HTMLInputElement).value = 'pw';
    document
      .querySelector('form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    // The same conversation returns, draft intact.
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Second chat' })).toBeTruthy();
    });
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('unsent draft');
  });
});

describe('error boundaries (Phase 8)', () => {
  it('contains a crashing region and recovers on retry', () => {
    let boom = true;
    function Bomb(): never {
      if (boom) throw new Error('region exploded');
      return undefined as never;
    }
    const { container } = render(
      <ErrorBoundary region="Transcript">
        <Bomb />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert').textContent).toMatch(/this part of the app hit an error/i);
    expect(screen.getByText('Transcript')).toBeTruthy();

    boom = false;
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(container.querySelector('.region-error')).toBeNull(); // recovered
  });
});

describe('empty states (Phase 8)', () => {
  it('no models available is honest, not a dead control', async () => {
    const server = standardServer();
    server.on('GET /api/models', async () => json({ groups: [] }));
    globalThis.fetch = server.fetch;

    render(<App />);
    await openChat();
    const btn = screen.getByRole('button', { name: /^Model:/ });
    expect(btn.textContent).toContain('No models available');
    expect(btn.hasAttribute('disabled')).toBe(true);
  });

  it('a slow model list shows a quiet pending label, then the models', async () => {
    const server = standardServer();
    const models = server.defer('GET /api/models');
    globalThis.fetch = server.fetch;

    render(<App />);
    const textarea = await openChat();
    // Fast requests never flash; slow ones show Loading… after the delay.
    expect(screen.getByRole('button', { name: /^Model:/ }).textContent).not.toContain('Loading…');
    await new Promise((r) => setTimeout(r, 280));
    expect(screen.getByRole('button', { name: /^Model:/ }).textContent).toContain('Loading…');

    models.resolve(json(MODELS));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^Model: m1$/ })).toBeTruthy();
    });
    expect((textarea as HTMLTextAreaElement).disabled).toBe(false);
  });
});
