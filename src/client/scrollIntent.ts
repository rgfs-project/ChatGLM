/**
 * Scroll intent (Phase 7): auto-scroll only while the user is pinned to the
 * bottom; a user scroll away unpins; programmatic scrolls and content
 * growth never count as user intent (the origin is tracked explicitly).
 *
 * A plain controller (not a hook) so the state machine is unit-testable
 * without a layout engine.
 */

export const PINNED_THRESHOLD_PX = 24;

export interface ScrollBox {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
  scrollTo?: (opts: { top: number; behavior?: 'auto' | 'smooth' }) => void;
}

/** True when the box is within the pinned threshold of the bottom. */
export function computePinned(box: ScrollBox, threshold = PINNED_THRESHOLD_PX): boolean {
  return box.scrollHeight - box.scrollTop - box.clientHeight < threshold;
}

export class ScrollIntentController {
  pinned = true;
  jumpVisible = false;
  private programmatic = false;
  /** The last programmatic scroll target (the origin's own event check). */
  private programmaticTop: number | null = null;
  /** scrollTop as of our last observation (user or own scroll). Content
   *  growth never changes scrollTop — a current scrollTop LOWER than this
   *  means the user moved the view, even if their scroll event was
   *  swallowed by browser coalescing. */
  private lastKnownTop = 0;

  constructor(
    private readonly prefersReducedMotion: () => boolean,
    private readonly onJumpChange: (visible: boolean) => void = () => {},
  ) {}

  /**
   * Scrolls the box if the host exposes scrollTo. jsdom (and any minimal
   * embedding) does not; the intent bookkeeping still applies.
   */
  private scrollTo(box: ScrollBox, top: number, behavior?: 'auto' | 'smooth'): void {
    if (typeof box.scrollTo !== 'function') return;
    this.programmaticTop = top;
    box.scrollTo(behavior ? { top, behavior } : { top });
  }

  /** A scroll event arrived. Programmatic origins are ignored exactly once. */
  userScroll(box: ScrollBox): void {
    const top = box.scrollTop;
    this.lastKnownTop = top;
    if (this.programmatic) {
      // Arrived at the programmatic target: the flight's own event.
      // Anything else (mid-flight drift, a user move) is real intent — a
      // chunk's auto-follow racing the user's scroll can no longer swallow
      // the user's event.
      if (this.programmaticTop !== null && Math.abs(top - this.programmaticTop) <= 1) {
        this.programmatic = false;
        return;
      }
      this.programmatic = false;
    }
    this.pinned = computePinned(box);
    if (this.pinned) {
      this.setJump(false);
    }
  }

  /** Content grew (delta, new message). Only pinned users follow it. */
  contentGrew(box: ScrollBox | null): void {
    if (this.pinned) {
      // Guard: content growth never changes scrollTop, so a current
      // scrollTop lower than the last observed one means the USER moved the
      // view up — their scroll event may have been swallowed by browser
      // coalescing. Never yank them back; honor the position and show the
      // jump chip instead.
      if (box && box.scrollTop < this.lastKnownTop) {
        this.pinned = false;
        this.setJump(true);
        return;
      }
      if (box && !this.prefersReducedMotion()) {
        this.programmatic = true;
        this.scrollTo(box, box.scrollHeight);
      }
      this.setJump(false);
    } else {
      this.setJump(true);
    }
  }

  /** The user pressed jump-to-latest. */
  jumpToLatest(box: ScrollBox): void {
    this.pinned = true;
    this.setJump(false);
    this.programmatic = true;
    // Instant: a one-event programmatic scroll keeps the origin check exact
    // (and matches the reduced-motion path).
    this.scrollTo(box, box.scrollHeight);
  }

  /** A new conversation was opened: reset to the bottom without intent. */
  reset(box: ScrollBox | null): void {
    this.pinned = true;
    this.setJump(false);
    if (box) {
      this.programmatic = true;
      this.scrollTo(box, box.scrollHeight);
    }
  }

  /**
   * The viewport changed size (on-screen keyboard, orientation, window
   * resize) — Phase 10. This is never user scroll intent: a pinned view
   * stays pinned and re-anchors to the new bottom so the latest message
   * stays visible next to the composer; an unpinned view keeps its
   * position exactly and never flips to "scrolled away" from geometry
   * changes alone.
   */
  viewportResize(box: ScrollBox | null): void {
    if (!box) return;
    if (this.pinned) {
      if (typeof box.scrollTo === 'function') {
        this.programmatic = true;
        this.scrollTo(box, box.scrollHeight);
      }
      this.setJump(false);
    }
  }

  private setJump(visible: boolean): void {
    if (this.jumpVisible !== visible) {
      this.jumpVisible = visible;
      this.onJumpChange(visible);
    }
  }
}
