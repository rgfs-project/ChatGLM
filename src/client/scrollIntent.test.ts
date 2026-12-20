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
