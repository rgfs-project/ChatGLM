// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { App } from './App';

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

const originalFetch = globalThis.fetch;

function mockFetchOnce(handler: () => Promise<Response>) {
  globalThis.fetch = (async () => handler()) as typeof fetch;
}

describe('App (Phase 1 health page)', () => {
  it('shows loading, then the health result', async () => {
    mockFetchOnce(
      async () =>
        new Response(JSON.stringify({ status: 'ok', version: '0.1.0' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    render(<App />);
    expect(screen.getByText(/checking server/i)).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByText(/server ok/i)).toBeTruthy();
    });
  });

  it('shows an error state when the server is unreachable', async () => {
    mockFetchOnce(async () => {
      throw new Error('network down');
    });
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeTruthy();
    });
  });

  it('shows an error state on a non-200 response', async () => {
    mockFetchOnce(async () => new Response('nope', { status: 503 }));
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeTruthy();
    });
  });
});
