// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { App } from './App';

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

const originalFetch = globalThis.fetch;

function mockFetch(handler: (input: RequestInfo | URL) => Promise<Response>) {
  globalThis.fetch = ((input: RequestInfo | URL) => handler(input)) as typeof fetch;
}

describe('App (Phase 2 chat page)', () => {
  it('loads models into the selector', async () => {
    mockFetch(async (input) => {
      if (String(input) === '/api/models') {
        return new Response(JSON.stringify({ models: ['model-a', 'model-b'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch: ${String(input)}`);
    });
    render(<App />);
    await waitFor(() => {
      expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('model-a');
    });
    expect(screen.getByPlaceholderText('Send a message…')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send message' })).toBeTruthy();
  });

  it('shows an error hint when models fail to load', async () => {
    mockFetch(async () => new Response('nope', { status: 502 }));
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/could not load models/i)).toBeTruthy();
    });
  });

  it('shows the empty state when no models are configured', async () => {
    mockFetch(async () => new Response(JSON.stringify({ models: [] }), { status: 200 }));
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/no models configured/i)).toBeTruthy();
    });
  });
});
