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
 * Visible focusables only: CSS-hidden controls (e.g. the sidebar head's
 * mode buttons, hidden below the breakpoint) are not tab stops, so the
 * trap must skip them — both for the initial focus and for wrap targets.
 */
function isFocusableVisible(el: HTMLElement): boolean {
  // checkVisibility accounts for hidden ANCESTORS (a button inside a
  // display:none container still reports its own display as grid — that
  // shadowed the drawer's hidden head controls and broke the trap).
  if (typeof el.checkVisibility === 'function') {
    return el.checkVisibility({ checkVisibilityCSS: true });
  }
  // jsdom and older engines: no layout information exists; the element's
  // own computed styles are the best available signal (nothing renders
  // hidden there — no stylesheets are loaded in tests).
  const cs = getComputedStyle(el);
  return cs.display !== 'none' && cs.visibility !== 'hidden';
}

function visibleFocusables(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(isFocusableVisible);
}

/**
 * Traps Tab focus inside `container` while active. Returns a release
 * function that also restores focus to `returnTo` (the trigger).
 */
export function trapFocus(container: HTMLElement, returnTo: HTMLElement | null): () => void {
  const previouslyFocused = returnTo ?? (document.activeElement as HTMLElement | null);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Tab') return;
    const focusables = visibleFocusables(container);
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
  const initial = visibleFocusables(container)[0];
  if (initial) initial.focus();
  else container.focus();

  return () => {
    container.removeEventListener('keydown', onKeyDown);
    if (previouslyFocused && document.contains(previouslyFocused)) {
      previouslyFocused.focus();
    }
  };
}
