// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { ScrollIntentController, computePinned, type ScrollBox } from './scrollIntent';

function box(over: Partial<ScrollBox> = {}): ScrollBox {
  const b = {
    scrollHeight: 1000,
    scrollTop: 900,
    clientHeight: 100,
    ...over,
    scrollTo: (o: { top: number }) => {
      b.scrollTop = o.top;
    },
  } as ScrollBox;
  return b;
}

describe('computePinned', () => {
  it('is pinned within the threshold of the bottom', () => {
    expect(computePinned(box({ scrollHeight: 1000, scrollTop: 985, clientHeight: 100 }))).toBe(
      true,
    );
    expect(computePinned(box({ scrollHeight: 1000, scrollTop: 900, clientHeight: 100 }))).toBe(
      true,
    );
  });

  it('is unpinned beyond the threshold', () => {
    expect(computePinned(box({ scrollHeight: 1000, scrollTop: 500, clientHeight: 100 }))).toBe(
      false,
    );
    expect(computePinned(box({ scrollHeight: 1000, scrollTop: 860, clientHeight: 100 }))).toBe(
      false,
    );
  });
});

describe('ScrollIntentController (Phase 7)', () => {
  it('content growth follows the user only while pinned', () => {
    const c = new ScrollIntentController(() => false);
    const b = box({ scrollHeight: 1000, scrollTop: 900, clientHeight: 100 });
    c.contentGrew(b);
    expect(b.scrollTop).toBe(1000); // auto-scrolled to the new bottom
    expect(c.pinned).toBe(true);
    expect(c.jumpVisible).toBe(false);
  });

  it('a user scroll away unpins; later growth shows jump-to-latest', () => {
    const c = new ScrollIntentController(() => false);
    const b = box({ scrollHeight: 1000, scrollTop: 900, clientHeight: 100 });
    // The user scrolls up.
    b.scrollTop = 300;
    c.userScroll(b);
    expect(c.pinned).toBe(false);

    // Content grows while unpinned: no auto-scroll, jump control appears.
    const grew = box({ scrollHeight: 2000, scrollTop: 300, clientHeight: 100 });
    c.contentGrew(grew);
    expect(grew.scrollTop).toBe(300); // viewport untouched
    expect(c.jumpVisible).toBe(true);
  });

  it('programmatic scrolls never count as user intent', () => {
    const c = new ScrollIntentController(() => false);
    const b = box({ scrollHeight: 2000, scrollTop: 200, clientHeight: 100 });
    // Unpin first.
    c.userScroll(b);
    expect(c.pinned).toBe(false);

    // A programmatic scroll fires a scroll event; it must NOT flip state.
    c.contentGrew(null); // still unpinned → jump appears
    expect(c.jumpVisible).toBe(true);

    // Now jump: pinned again via explicit intent.
    c.jumpToLatest(b);
    expect(b.scrollTop).toBe(2000);
    expect(c.pinned).toBe(true);
    expect(c.jumpVisible).toBe(false);

    // The programmatic scroll's own event is consumed exactly once and does
    // not unpinned the user.
    c.userScroll(b);
    expect(c.pinned).toBe(true);
  });

  it('reduced motion disables growth auto-scroll; the user keeps control', () => {
    const c = new ScrollIntentController(() => true);
    const b = box({ scrollHeight: 1000, scrollTop: 900, clientHeight: 100 });
    c.contentGrew(b);
    expect(b.scrollTop).toBe(900); // untouched
    expect(c.pinned).toBe(true);
  });

  it('jump visibility callbacks fire only on change', () => {
    const events: boolean[] = [];
    const c = new ScrollIntentController(
      () => false,
      (v) => events.push(v),
    );
    const b = box({ scrollHeight: 1000, scrollTop: 900, clientHeight: 100 });
    c.contentGrew(b); // pinned: no jump
    expect(events).toEqual([]);
    // The auto-scroll fires its own scroll event, consumed as non-user intent.
    c.userScroll(b);
    // Now the user scrolls up: unpinned.
    b.scrollTop = 100;
    c.userScroll(b);
    c.contentGrew(b); // jump appears
    expect(events).toEqual([true]);
    c.contentGrew(b); // still visible: no duplicate callback
    expect(events).toEqual([true]);
    c.jumpToLatest(b);
    expect(events).toEqual([true, false]);
  });
});

describe('auto-follow never fights the user (Phase 10 guard)', () => {
  it('content growth honors a view the user already moved away from the bottom', () => {
    const c = new ScrollIntentController(() => false);
    const b = box({ scrollHeight: 1000, scrollTop: 900, clientHeight: 100 });
    c.userScroll(b); // observed: the view rests 900 (pinned)
    // The user scrolls up; the scroll event is swallowed by coalescing, so
    // `pinned` is still true — but the live scrollTop has moved down.
    b.scrollTop = 200;
    c.contentGrew(b);
    expect(b.scrollTop).toBe(200); // never yanked back
    expect(c.pinned).toBe(false); // the observed position wins
    expect(c.jumpVisible).toBe(true);
  });

  it('content growth still follows a genuinely pinned view', () => {
    const c = new ScrollIntentController(() => false);
    const b = box({ scrollHeight: 1000, scrollTop: 900, clientHeight: 100 });
    c.contentGrew(b);
    expect(b.scrollTop).toBe(1000);
    expect(c.pinned).toBe(true);
  });
});

describe('viewportResize (Phase 10)', () => {
  it('a pinned view re-anchors to the new bottom without recording intent', () => {
    const c = new ScrollIntentController(() => false);
    const b = box({ scrollHeight: 1000, scrollTop: 900, clientHeight: 100 });
    // The keyboard opens: clientHeight shrinks, the distance to the bottom
    // grows, but the user never scrolled.
    b.clientHeight = 60;
    c.viewportResize(b);
    expect(b.scrollTop).toBe(1000); // re-anchored to the new bottom
    expect(c.pinned).toBe(true);
    expect(c.jumpVisible).toBe(false);
    // The re-anchor's own scroll event is programmatic, not intent.
    c.userScroll(b);
    expect(c.pinned).toBe(true);
  });

  it('an unpinned view keeps its position — geometry alone never flips intent', () => {
    const c = new ScrollIntentController(() => false);
    const b = box({ scrollHeight: 1000, scrollTop: 500, clientHeight: 100 });
    c.userScroll(b); // the user scrolled away
    expect(c.pinned).toBe(false);
    b.clientHeight = 60; // keyboard opens
    c.viewportResize(b);
    expect(b.scrollTop).toBe(500); // untouched
    expect(c.pinned).toBe(false);
    // A resize never manufactures a jump chip either: only new content
    // while reading above the bottom does.
    expect(c.jumpVisible).toBe(false);
    c.contentGrew(b);
    expect(c.jumpVisible).toBe(true); // content, not geometry, shows it
  });

  it('a null box (no transcript mounted) is a no-op', () => {
    const c = new ScrollIntentController(() => false);
    expect(() => c.viewportResize(null)).not.toThrow();
    expect(c.pinned).toBe(true);
  });

  it('a pinned view without scrollTo (jsdom-style box) stays pinned silently', () => {
    const c = new ScrollIntentController(() => false);
    const b = { scrollHeight: 1000, scrollTop: 900, clientHeight: 100 } as ScrollBox;
    c.viewportResize(b);
    expect(b.scrollTop).toBe(900);
    expect(c.pinned).toBe(true);
    expect(c.jumpVisible).toBe(false);
  });
});
