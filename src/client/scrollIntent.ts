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
    box.scrollTo(behavior ? { top, behavior } : { top });
  }

  /** A scroll event arrived. Programmatic origins are ignored exactly once. */
  userScroll(box: ScrollBox): void {
    if (this.programmatic) {
      this.programmatic = false;
      return;
    }
    this.pinned = computePinned(box);
    if (this.pinned) {
      this.setJump(false);
    }
  }

  /** Content grew (delta, new message). Only pinned users follow it. */
  contentGrew(box: ScrollBox | null): void {
    if (this.pinned) {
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
    this.scrollTo(box, box.scrollHeight, 'smooth');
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

  private setJump(visible: boolean): void {
    if (this.jumpVisible !== visible) {
      this.jumpVisible = visible;
      this.onJumpChange(visible);
    }
  }
}
