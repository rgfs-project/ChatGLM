// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

const AUTHED_SESSION = {
  authenticated: true,
  user: { id: 'u1', username: 'alice', role: 'user' as const, status: 'active' },
  csrfToken: 'csrf-1',
};

describe('App auth gate', () => {
  it('renders the neutral frame while auth is unknown — no sign-in flash', async () => {
    let resolveSession: (v: Response) => void = () => {};
    const gate = new Promise<Response>((r) => (resolveSession = r));
    mockFetch(async (input) => {
      if (String(input) === '/api/auth/session') return gate;
      throw new Error(`unexpected fetch: ${String(input)}`);
    });
    const { container } = render(<App />);
    // While unknown: empty shell, no login form, no brand text yet.
    expect(screen.queryByRole('button', { name: /^sign in$/i })).toBeNull();
    expect(container.querySelector('.app-shell')).toBeTruthy();
    resolveSession(json({ authenticated: false }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^sign in$/i })).toBeTruthy();
    });
  });

  it('shows the login screen when unauthenticated', async () => {
    mockFetch(async (input) => {
      if (String(input) === '/api/auth/session') return json({ authenticated: false });
      throw new Error(`unexpected fetch: ${String(input)}`);
    });
    render(<App />);
    await waitFor(() => {
      expect(screen.getByLabelText(/username/i)).toBeTruthy();
      expect(screen.getByLabelText(/password/i)).toBeTruthy();
      expect(screen.getByRole('button', { name: /^sign in$/i })).toBeTruthy();
    });
  });

  it('sidebar expand moves focus to the first nav row (INV-30)', async () => {
    mockFetch(async (input) => {
      const url = String(input);
      if (url === '/api/auth/session') return json(AUTHED_SESSION);
      if (url === '/api/models') return json({ groups: [] });
      if (url === '/api/conversations')
        return json({
          conversations: [
            {
              id: 'c1',
              title: 'First chat',
              createdAt: '2026-01-01T00:00:00Z',
              updatedAt: '2026-01-01T00:00:00Z',
              messageCount: 3,
              malformed: false,
            },
          ],
        });
      throw new Error(`unexpected fetch: ${url}`);
    });
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('alice')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Sidebar' }));
    fireEvent.click(screen.getByRole('button', { name: 'Expand Sidebar' }));
    await waitFor(() => {
      // The expand handler focuses the first nav row (the App wiring for
      // focusFirstNav — INV-30).
      expect(document.activeElement?.hasAttribute('data-focus-nav')).toBe(true);
    });
  });

  it('renders the chat shell when authenticated', async () => {
    mockFetch(async (input) => {
      const url = String(input);
      if (url === '/api/auth/session') return json(AUTHED_SESSION);
      if (url === '/api/models')
        return json({
          groups: [
            {
              providerId: 'p1',
              name: 'Provider one',
              status: 'available',
              stale: false,
              models: ['m1'],
            },
          ],
        });
      if (url === '/api/conversations') return json({ conversations: [] });
      throw new Error(`unexpected fetch: ${url}`);
    });
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('alice')).toBeTruthy();
      expect(screen.getByText(/no chats yet/i)).toBeTruthy();
      expect(screen.getByText(/where should we begin/i)).toBeTruthy();
    });
  });

  it('shows the register form from the link, and a closed-server error inline', async () => {
    mockFetch(async (input) => {
      const url = String(input);
      if (url === '/api/auth/session') return json({ authenticated: false });
      if (url === '/api/auth/register') {
        return json(
          { error: { code: 'REGISTRATION_CLOSED', message: 'Registration is closed' } },
          403,
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /create an account/i })).toBeTruthy();
    });
    screen.getByRole('button', { name: /create an account/i }).click();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /create account/i })).toBeTruthy();
    });
    // Submit the register form with valid-shaped values.
    const form = document.querySelector('form');
    expect(form).toBeTruthy();
    (screen.getByLabelText(/username/i) as HTMLInputElement).value = 'newuser';
    (screen.getByLabelText(/password/i) as HTMLInputElement).value = 'password-123';
    form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toMatch(/registration is closed/i);
    });
  });
});
