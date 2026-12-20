// @vitest-environment jsdom
/**
 * Focus management tests (Phase 7, INV-30): modal focus trap, focus return,
 * and presence behavior.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { Modal } from './Modal';
import { focusElement, focusFirstNav, focusMain, focusTranscript, trapFocus } from './focus';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('route-change focus (INV-30)', () => {
  it('focusMain moves focus to the main heading (already focusable via -1)', () => {
    document.body.innerHTML = '<h1 data-focus-main tabindex="-1">Chat</h1>';
    const h1 = document.querySelector('[data-focus-main]') as HTMLElement;
    focusMain();
    expect(document.activeElement).toBe(h1);
    // The container stays programmatically focusable only — never tab order.
    expect(h1.tabIndex).toBe(-1);
  });

  it('focusTranscript moves focus to the transcript container', () => {
    document.body.innerHTML = '<div data-focus-transcript tabindex="-1"></div>';
    const el = document.querySelector('[data-focus-transcript]') as HTMLElement;
    focusTranscript();
    expect(document.activeElement).toBe(el);
  });

  it('focusFirstNav moves focus to the first nav row; focusElement is a no-op on null', () => {
    document.body.innerHTML = '<button data-focus-nav>First</button>';
    const btn = document.querySelector('[data-focus-nav]') as HTMLElement;
    expect(focusElement(null)).toBeNull();
    focusFirstNav();
    expect(document.activeElement).toBe(btn);
  });
});

describe('trapFocus', () => {
  it('Tab cycles inside the container and returns focus on release', () => {
    const { container } = render(
      <div>
        <button>outside</button>
        <div id="trap">
          <button>first</button>
          <button>second</button>
        </div>
      </div>,
    );
    const trap = container.querySelector('#trap') as HTMLElement;
    const trigger = screen.getByText('outside');
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const release = trapFocus(trap, trigger);
    expect(document.activeElement).toBe(screen.getByText('first'));

    // Tab from the last wraps to the first.
    screen.getByText('second').focus();
    fireEvent.keyDown(trap, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByText('first'));

    // Shift+Tab from the first wraps to the last.
    fireEvent.keyDown(trap, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(screen.getByText('second'));

    release();
    expect(document.activeElement).toBe(trigger);
  });
});

describe('Modal (INV-30)', () => {
  it('opens with focus inside, traps Tab, closes on Escape, returns focus', async () => {
    function Open() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button id="trigger" onClick={() => setOpen(true)}>
            open
          </button>
          <Modal title="Confirm" open={open} onClose={() => setOpen(false)}>
            <h2>Confirm</h2>
            <button>stay</button>
          </Modal>
        </div>
      );
    }

    const trigger = render(<Open />).container.querySelector('#trigger') as HTMLElement;
    trigger.focus();
    fireEvent.click(trigger);
    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeTruthy();
    });
    expect(document.activeElement).toBe(screen.getByText('stay'));

    // Tab cycles within the dialog.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Tab' });
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);

    // Escape closes and focus returns to the trigger.
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(document.activeElement).toBe(trigger);
  });

  it('never renders when closed — a dialog is there or not, never animated', () => {
    const { container } = render(
      <Modal title="Confirm" open={false} onClose={() => {}}>
        <p>hidden</p>
      </Modal>,
    );
    expect(container.querySelector('.modal-backdrop')).toBeNull();
    expect(document.querySelector('.modal-backdrop')).toBeNull();
  });
});
