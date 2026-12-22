// @vitest-environment jsdom
/**
 * Phase 7 chat behaviors: composer keyboard, malformed state, streaming
 * state transitions (INV-22/INV-30 adjacent behaviors live elsewhere).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from './App';
import { clearResourceCache } from './resource';

// jsdom without pretendToBeVisual lacks requestAnimationFrame; App uses it
// on conversation open and sidebar expand.
if (typeof globalThis.requestAnimationFrame === 'undefined') {
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
    setTimeout(() => cb(Date.now()), 0) as unknown as number) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) =>
    clearTimeout(id as unknown as ReturnType<typeof setTimeout>)) as typeof cancelAnimationFrame;
}

/* ---------- fake EventSource ---------- */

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

const originalFetch = globalThis.fetch;
const originalEventSource: typeof EventSource | undefined = globalThis.EventSource;

// jsdom has no matchMedia implementation; the app probes it for reduced
// motion, so stub the "no preference" answer.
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

/* ---------- fixtures ---------- */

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

function convo(id: string, title: string, malformed = false) {
  return {
    id,
    title,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    messageCount: 3,
    malformed,
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

interface Call {
  url: string;
  method: string;
  body?: string;
}

function mockFetch(handler: (url: string, method: string, body?: string) => Response) {
  const calls: Call[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url, method, body });
    return Promise.resolve(handler(url, method, body));
  }) as typeof fetch;
  return calls;
}

/**
 * Standard authed server: one healthy conversation `id` with `messages`.
 * `persist()` simulates the server having written the streamed assistant
 * reply durably, so the next conversation read returns it.
 */
function standardMock(id: string) {
  let persisted = false;
  const calls = mockFetch((url, method) => {
    if (url === '/api/auth/session' && method === 'GET') return json(AUTHED_SESSION);
    if (url === '/api/models' && method === 'GET') return json(MODELS);
    if (url === '/api/conversations' && method === 'GET')
      return json({ conversations: [convo(id, 'Test chat')] });
    if (url === `/api/conversations/${id}` && method === 'GET') {
      const messages = [
        { id: 'm0', role: 'user' as const, content: 'hi there' },
        { id: 'm1', role: 'assistant' as const, content: 'greetings', status: 'complete' },
        ...(persisted
          ? [{ id: 'am1', role: 'assistant' as const, content: 'Hello', status: 'complete' }]
          : []),
      ];
      return json({ messages, malformed: false });
    }
    if (url === '/api/generations' && method === 'POST')
      return json({ generationId: 'g1', assistantMessageId: 'am1' });
    throw new Error(`unexpected fetch: ${method} ${url}`);
  });
  return {
    calls,
    /** The server has durably written the reply for the current generation. */
    persist: () => {
      persisted = true;
    },
  };
}

async function openChat() {
  const row = await screen.findByRole('button', { name: /test chat/i });
  fireEvent.click(row);
  await waitFor(() => {
    expect(screen.getByRole('heading', { name: 'Test chat' })).toBeTruthy();
  });
  expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('');
  return screen.getByLabelText('Message') as HTMLTextAreaElement;
}

/* ---------- tests ---------- */

describe('App composer keyboard', () => {
  it('Enter sends the message; the composer clears and the generation posts', async () => {
    const { calls } = standardMock('c1');
    render(<App />);
    const textarea = await openChat();

    fireEvent.change(textarea, { target: { value: 'hello world' } });
    const ev = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    textarea.dispatchEvent(ev);

    expect(ev.defaultPrevented).toBe(true);
    await waitFor(() => {
      const gen = calls.find((c) => c.url === '/api/generations');
      expect(gen?.method).toBe('POST');
      expect(JSON.parse(gen?.body ?? '{}')).toEqual({
        conversationId: 'c1',
        providerId: 'p1',
        model: 'm1',
        content: 'hello world',
      });
    });
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('');
  });

  it('Shift+Enter inserts a newline instead of sending', async () => {
    const { calls } = standardMock('c2');
    render(<App />);
    const textarea = await openChat();

    fireEvent.change(textarea, { target: { value: 'line one' } });
    const ev = new KeyboardEvent('keydown', {
      key: 'Enter',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    textarea.dispatchEvent(ev);

    // The default (newline) must not be prevented, and nothing is sent.
    expect(ev.defaultPrevented).toBe(false);
    expect(calls.find((c) => c.url === '/api/generations')).toBeUndefined();
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('line one');
  });
});

describe('App malformed conversation', () => {
  it('shows the corrupted state, locks the composer, and offers only delete', async () => {
    const calls = mockFetch((url, method) => {
      if (url === '/api/auth/session' && method === 'GET') return json(AUTHED_SESSION);
      if (url === '/api/models' && method === 'GET') return json(MODELS);
      if (url === '/api/conversations' && method === 'GET')
        return json({ conversations: [convo('c3', 'Broken', true)] });
      if (url === '/api/conversations/c3' && method === 'GET')
        return json(
          { error: { code: 'MALFORMED_CONVERSATION', message: 'Conversation file is damaged' } },
          422,
        );
      throw new Error(`unexpected fetch: ${method} ${url}`);
    });
    render(<App />);

    // The row shows "Corrupted", not the stored title.
    const row = await screen.findByRole('button', { name: /corrupted/i });
    fireEvent.click(row);

    await waitFor(() => {
      expect(screen.getByText(/this chat can’t be opened/i)).toBeTruthy();
    });
    expect(screen.getByText(/you can still delete/i)).toBeTruthy();
    // Composer is disabled and the send button can never fire.
    const textarea = screen.getByLabelText('Message') as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Send' }).hasAttribute('disabled')).toBe(true);
    // The damaged conversation is never fetched for content again (INV-14
    // behavior: one probe is allowed, then the state explains itself).
    expect(calls.filter((c) => c.url === '/api/conversations/c3').length).toBe(1);
  });
});

describe('App streaming', () => {
  it('walks pending → streaming → completed, locking and unlocking the composer', async () => {
    const { calls, persist } = standardMock('c4');
    render(<App />);
    const textarea = await openChat();

    fireEvent.change(textarea, { target: { value: 'hi' } });
    textarea.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );

    // The stream opens for the posted generation id.
    await waitFor(() => {
      expect(FakeEventSource.instances.length).toBeGreaterThan(0);
    });
    const es = FakeEventSource.instances.at(-1)!;
    expect(es.url).toBe('/api/generations/g1/stream');

    // While live: composer locked, stop button instead of send.
    await waitFor(() => {
      expect((screen.getByLabelText('Message') as HTMLTextAreaElement).disabled).toBe(true);
    });
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();

    // Reasoning streams first: the summary reads "Thinking".
    es.fire('snapshot', { state: 'streaming', content: '', reasoning: 'thinking it over' });
    await waitFor(() => {
      expect(document.querySelector('.reasoning summary')?.textContent).toBe('Thinking');
    });
    expect(screen.getByText('thinking it over')).toBeTruthy();
    const details = document.querySelector('details.reasoning') as HTMLDetailsElement;
    details.open = true;

    // The first answer token collapses it and reports the duration.
    es.fire('delta', { content: 'He' });
    await waitFor(() => {
      expect(screen.getByText('He')).toBeTruthy();
    });
    expect(document.querySelector('.reasoning summary')?.textContent).toBe('Thought for 1s');
    expect(details.open).toBe(false);

    // Deltas append.
    es.fire('delta', { content: 'llo' });
    await waitFor(() => {
      expect(screen.getByText('Hello')).toBeTruthy();
    });

    // Done: the stream closes, lists refresh, composer unlocks.
    // The server has persisted the reply; the reload paints it and the live
    // block retires — the text exists exactly once, with no flash.
    persist();
    es.fire('done', { state: 'completed' });
    await waitFor(() => {
      expect(es.closed).toBe(true);
    });
    await waitFor(() => {
      expect(
        calls.filter((c) => c.url === '/api/conversations' && c.method === 'GET').length,
      ).toBeGreaterThanOrEqual(2);
    });
    expect(
      calls.filter((c) => c.url === '/api/conversations/c4' && c.method === 'GET').length,
    ).toBeGreaterThanOrEqual(2);
    await waitFor(() => {
      expect((screen.getByLabelText('Message') as HTMLTextAreaElement).disabled).toBe(false);
    });
    // The live block is retired; the durable row paints the reply once.
    await waitFor(() => {
      expect(document.querySelector('.live-block')).toBeNull();
    });
    expect(screen.getByText('Hello')).toBeTruthy();
  });

  it('resumes observation when the conversation reports an active generation', async () => {
    // Simulates a reload with a generation in flight: the server (not
    // client state) is the source of truth for what to observe.
    const calls = mockFetch((url, method) => {
      if (url === '/api/auth/session' && method === 'GET') return json(AUTHED_SESSION);
      if (url === '/api/models' && method === 'GET') return json(MODELS);
      if (url === '/api/conversations' && method === 'GET')
        return json({ conversations: [convo('c5', 'Test chat')] });
      if (url === '/api/conversations/c5' && method === 'GET')
        return json({
          messages: [{ id: 'm0', role: 'user' as const, content: 'continue this' }],
          malformed: false,
          activeGenerationId: 'g-live',
        });
      throw new Error(`unexpected fetch: ${method} ${url}`);
    });
    render(<App />);
    const row = await screen.findByRole('button', { name: /test chat/i });
    fireEvent.click(row);

    await waitFor(() => {
      expect(FakeEventSource.instances.length).toBeGreaterThan(0);
    });
    expect(FakeEventSource.instances.at(-1)!.url).toBe('/api/generations/g-live/stream');
    // The composer locks because a generation is in flight here.
    await waitFor(() => {
      expect((screen.getByLabelText('Message') as HTMLTextAreaElement).disabled).toBe(true);
    });
    expect(calls.find((c) => c.url === '/api/generations')).toBeUndefined();
  });
});
