// @vitest-environment jsdom
/**
 * Phase 9 client smoke tests: the admin entry is role-gated in the UI
 * (cosmetic — the server enforces), the panel renders inside the shell,
 * and leaving it returns to the conversation without losing state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from './App';
import { clearResourceCache } from './resource';

if (typeof globalThis.requestAnimationFrame === 'undefined') {
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
    setTimeout(() => cb(Date.now()), 0) as unknown as number) as typeof requestAnimationFrame;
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

const originalFetch = globalThis.fetch;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  clearResourceCache();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function mockServer(role: 'user' | 'admin') {
  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/auth/session' && method === 'GET')
      return Promise.resolve(
        json({
          authenticated: true,
          user: { id: 'u1', username: 'root', role, status: 'active' },
          csrfToken: 'c1',
        }),
      );
    if (url === '/api/models' && method === 'GET')
      return Promise.resolve(
        json({
          groups: [
            {
              providerId: 'p1',
              name: 'Provider one',
              status: 'available',
              stale: false,
              models: ['m1'],
            },
          ],
        }),
      );
    if (url === '/api/conversations' && method === 'GET')
      return Promise.resolve(
        json({
          conversations: [
            {
              id: 'c1',
              title: 'Test chat',
              createdAt: 't',
              updatedAt: 't',
              messageCount: 2,
              malformed: false,
            },
          ],
        }),
      );
    if (url === '/api/conversations/c1' && method === 'GET')
      return Promise.resolve(
        json({
          messages: [{ id: 'm0', role: 'user', content: 'hello' }],
          malformed: false,
        }),
      );
    if (url === '/api/admin/users' && method === 'GET')
      return Promise.resolve(
        json({
          users: [
            {
              id: 'u1',
              username: 'root',
              role: 'admin',
              status: 'active',
              createdAt: 't',
              conversationCount: 1,
            },
          ],
        }),
      );
    if (url === '/api/admin/settings' && method === 'GET')
      return Promise.resolve(
        json({ registrationMode: undefined, effectiveRegistrationMode: 'closed' }),
      );
    return Promise.reject(new Error(`unexpected fetch: ${method} ${url}`));
  };
}

describe('admin panel (Phase 9)', () => {
  it('is offered to admins, renders inside the shell, and hides from regular users', async () => {
    globalThis.fetch = mockServer('admin');
    render(<App />);

    // Open a conversation first: leaving admin must return to it.
    fireEvent.click(await screen.findByRole('button', { name: /test chat/i }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Test chat' })).toBeTruthy();
    });

    // Admin entry in the settings dialog.
    fireEvent.click(screen.getByRole('button', { name: /settings$/i }));
    fireEvent.click(screen.getByRole('button', { name: /open admin/i }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Admin' })).toBeTruthy();
    });
    // The users table renders with the admin's own row (scoped: the sidebar
    // also paints the username on the user chip).
    const table = await screen.findByRole('table');
    await waitFor(() => {
      expect(table.textContent).toContain('root');
    });
    // Tabs navigate.
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    await waitFor(() => {
      expect(screen.getByText('Registration')).toBeTruthy();
    });

    // Leaving via a conversation row returns to the transcript.
    fireEvent.click(screen.getByRole('button', { name: /test chat/i }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Test chat' })).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull();
  });

  it('regular users never see the admin entry', async () => {
    globalThis.fetch = mockServer('user');
    render(<App />);
    await screen.findByRole('button', { name: /test chat/i });
    fireEvent.click(screen.getByRole('button', { name: /settings$/i }));
    expect(screen.queryByRole('button', { name: /open admin/i })).toBeNull();
  });
});
