// @vitest-environment jsdom
/**
 * Mobile drawer (Phase 10): below the 820px breakpoint the sidebar is a
 * modal — focus trapped inside, the chat pane inert while open, Escape and
 * backdrop dismissal, focus restored to the menu trigger (INV-33).
 * jsdom applies no CSS, so the layout media query is stubbed directly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from './App';
import { clearResourceCache } from './resource';

const originalFetch = globalThis.fetch;

// The single controllable "viewport": the drawer layout query.
let drawerLayoutMatches = false;

beforeEach(() => {
  clearResourceCache();
  drawerLayoutMatches = false;
  window.matchMedia = ((q: string) => ({
    matches: q === '(max-width: 819px)' ? drawerLayoutMatches : false,
    media: q,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const AUTHED_SESSION = {
  authenticated: true,
  user: { id: 'u1', username: 'alice', role: 'user' as const, status: 'active' },
  csrfToken: 'csrf-1',
};

const MODELS = {
  groups: [
    { providerId: 'p1', name: 'Provider one', status: 'available', stale: false, models: ['m1'] },
  ],
};

/** Authed boot with one healthy conversation. */
function mockServer() {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/auth/session' && method === 'GET') return json(AUTHED_SESSION);
    if (url === '/api/models' && method === 'GET') return json(MODELS);
    if (url === '/api/conversations' && method === 'GET')
      return json({
        conversations: [{ id: 'c1', title: 'Test chat', messageCount: 2, updatedAt: 1 }],
      });
    if (url === '/api/conversations/c1' && method === 'GET')
      return json({
        malformed: false,
        messages: [
          { id: 'm0', role: 'user' as const, content: 'hi' },
          { id: 'm1', role: 'assistant' as const, content: 'greetings', status: 'complete' },
        ],
      });
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }) as unknown as typeof fetch;
}

async function boot() {
  drawerLayoutMatches = true;
  mockServer();
  render(<App />);
  await screen.findByRole('button', { name: /test chat/i });
}

describe('mobile drawer (Phase 10, INV-33)', () => {
  it('renders the drawer trigger only below the breakpoint', async () => {
    drawerLayoutMatches = false;
    mockServer();
    render(<App />);
    await screen.findByRole('button', { name: /test chat/i });
    expect(screen.queryByRole('button', { name: /open sidebar/i })).toBeNull();
  });

  it('opens as a modal: backdrop shown, chat pane inert, focus inside the sidebar', async () => {
    await boot();
    fireEvent.click(screen.getByRole('button', { name: /open sidebar/i }));
    const backdrop = document.querySelector('.drawer-backdrop');
    expect(backdrop).toBeTruthy();
    const pane = document.querySelector('.chat-pane');
    expect(pane?.hasAttribute('inert')).toBe(true);
    // The trap moved focus into the sidebar.
    const sidebar = document.querySelector('.sidebar');
    expect(sidebar?.contains(document.activeElement)).toBe(true);
  });

  it('Escape closes the drawer, lifts inert, and restores focus to the trigger', async () => {
    await boot();
    const trigger = screen.getByRole('button', { name: /open sidebar/i });
    fireEvent.click(trigger);
    expect(document.querySelector('.chat-pane')?.hasAttribute('inert')).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => {
      expect(document.querySelector('.drawer-backdrop')).toBeNull();
    });
    expect(document.querySelector('.chat-pane')?.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it('Tab cycles inside the drawer while open', async () => {
    await boot();
    fireEvent.click(screen.getByRole('button', { name: /open sidebar/i }));
    const sidebar = document.querySelector('.sidebar') as HTMLElement;
    // Walk to the last focusable element, then Tab wraps to the first.
    const focusables = sidebar.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    const last = focusables[focusables.length - 1];
    const first = focusables[0];
    if (!last || !first) throw new Error('drawer has no focusable elements');
    last.focus();
    fireEvent.keyDown(sidebar, { key: 'Tab' });
    expect(document.activeElement).toBe(first);
    // Shift+Tab from the first wraps back to the last.
    fireEvent.keyDown(sidebar, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it('the backdrop dismisses the drawer', async () => {
    await boot();
    fireEvent.click(screen.getByRole('button', { name: /open sidebar/i }));
    const backdrop = document.querySelector('.drawer-backdrop') as HTMLElement;
    fireEvent.click(backdrop);
    await waitFor(() => {
      expect(document.querySelector('.drawer-backdrop')).toBeNull();
      expect(document.querySelector('.chat-pane')?.hasAttribute('inert')).toBe(false);
    });
  });

  it('opening a conversation dismisses the drawer', async () => {
    await boot();
    fireEvent.click(screen.getByRole('button', { name: /open sidebar/i }));
    fireEvent.click(screen.getByRole('button', { name: /test chat/i }));
    await waitFor(() => {
      expect(document.querySelector('.drawer-backdrop')).toBeNull();
      expect(document.querySelector('.chat-pane')?.hasAttribute('inert')).toBe(false);
    });
    // The drawer did not close the conversation view: messages rendered.
    expect(await screen.findByText('greetings')).toBeTruthy();
  });
});
