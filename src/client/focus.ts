/**
 * FocusManager (Phase 7, INV-30): one place for focus behavior on route
 * changes and overlay interactions (WCAG 2.4.3).
 *
 * - focusMain: conversation switch / route change → transcript heading
 * - focusTranscript: conversation switch → the scrollable transcript
 * - trapFocus: modal open → Tab cycles inside; focus returns to the trigger
 * - focusFirstNav: sidebar expanded → first nav item
 *
 * Generation completion never steals focus (callers simply don't call us).
 */

/** Moves focus to an element if it exists; returns the element. */
export function focusElement(el: HTMLElement | null): HTMLElement | null {
  if (el) el.focus();
  return el;
}

/** Route/conversation change: focus the main content heading. */
export function focusMain(): void {
  const el = document.querySelector<HTMLElement>('[data-focus-main]');
  if (el) {
    el.setAttribute('tabindex', '-1');
    el.focus();
  }
}

/** Conversation switch: focus the transcript container. */
export function focusTranscript(): void {
  const el = document.querySelector<HTMLElement>('[data-focus-transcript]');
  if (el) el.focus();
}

/** Sidebar expanded: focus the first conversation/nav item. */
export function focusFirstNav(): void {
  const el = document.querySelector<HTMLElement>('[data-focus-nav]');
  if (el) el.focus();
}

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Traps Tab focus inside `container` while active. Returns a release
 * function that also restores focus to `returnTo` (the trigger).
 */
export function trapFocus(container: HTMLElement, returnTo: HTMLElement | null): () => void {
  const previouslyFocused = returnTo ?? (document.activeElement as HTMLElement | null);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Tab') return;
    const focusables = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (focusables.length === 0) {
      e.preventDefault();
      return;
    }
    const first = focusables[0] as HTMLElement;
    const last = focusables.at(-1) as HTMLElement;
    if (
      e.shiftKey &&
      (document.activeElement === first || !container.contains(document.activeElement))
    ) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    } else if (!e.shiftKey && !container.contains(document.activeElement)) {
      e.preventDefault();
      first.focus();
    }
  };

  container.addEventListener('keydown', onKeyDown);
  const initial = container.querySelector<HTMLElement>(FOCUSABLE);
  if (initial) initial.focus();
  else container.focus();

  return () => {
    container.removeEventListener('keydown', onKeyDown);
    if (previouslyFocused && document.contains(previouslyFocused)) {
      previouslyFocused.focus();
    }
  };
}
