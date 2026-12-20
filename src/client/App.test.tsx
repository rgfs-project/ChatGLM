// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { App } from './App';

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

const originalFetch = globalThis.fetch;

function mockFetch(handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    handler(input, init)) as typeof fetch;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('App (Phase 3 shell)', () => {
  it('loads models and conversations, renders the empty state', async () => {
    mockFetch(async (input) => {
      if (String(input) === '/api/models') return json({ models: ['model-a', 'model-b'] });
      if (String(input) === '/api/conversations') return json({ conversations: [] });
      throw new Error(`unexpected fetch: ${String(input)}`);
    });
    render(<App />);
    await waitFor(() => {
      expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('model-a');
    });
    expect(screen.getByText(/no conversations yet/i)).toBeTruthy();
    expect(screen.getByText(/where should we begin/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New conversation' })).toBeTruthy();
  });

  it('shows an error hint when models fail to load', async () => {
    mockFetch(async () => new Response('nope', { status: 502 }));
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/could not load/i)).toBeTruthy();
    });
  });

  it('lists conversations and opens one on click', async () => {
    mockFetch(async (input) => {
      const url = String(input);
      if (url === '/api/models') return json({ models: ['m1'] });
      if (url === '/api/conversations')
        return json({
          conversations: [
            {
              id: '11111111-1111-1111-1111-111111111111',
              title: 'Trip planning',
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
              messageCount: 2,
              malformed: false,
            },
          ],
        });
      if (url.startsWith('/api/conversations/11111111')) {
        return json({
          id: '11111111-1111-1111-1111-111111111111',
          title: 'Trip planning',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          malformed: false,
          messages: [
            { id: 'u1', role: 'user', content: 'hello' },
            { id: 'a1', role: 'assistant', content: 'world', status: 'complete' },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    render(<App />);
    const btn = await screen.findByText('Trip planning');
    btn.click();
    await waitFor(() => {
      expect(screen.getByText('hello')).toBeTruthy();
      expect(screen.getByText('world')).toBeTruthy();
    });
  });
});
