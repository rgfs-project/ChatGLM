import io

p = 'src/client/scrollIntent.ts'
s = io.open(p, encoding='utf-8').read()
W = lambda: io.open(p, 'w', encoding='utf-8', newline='\n').write(s)

# 1. The programmatic target is recorded; the arrival rule is positional.
old = """  private programmatic = false;

  private lastKnownTop = 0;"""
new = """  private programmatic = false;

  /** The last programmatic scroll target (the origin's own event check). */
  private programmaticTop: number | null = null;

  private lastKnownTop = 0;"""
assert old in s, 'fields'
s = s.replace(old, new); W()

# 2. scrollTo records the target.
old = """  private scrollTo(box: ScrollBox, top: number, behavior?: 'auto' | 'smooth'): void {
    if (typeof box.scrollTo !== 'function') return;
    box.scrollTo(behavior ? { top, behavior } : { top });
  }"""
new = """  private scrollTo(box: ScrollBox, top: number, behavior?: 'auto' | 'smooth'): void {
    if (typeof box.scrollTo !== 'function') return;
    this.programmaticTop = top;
    box.scrollTo(behavior ? { top, behavior } : { top });
  }"""
assert old in s, 'scrollTo'
s = s.replace(old, new); W()

# 3. userScroll: an event at the programmatic target is the flight itself;
#    anything else is user intent — position decides, never a once-flag
#    (a chunk's follow racing the user's scroll can no longer swallow it).
old = """  userScroll(box: ScrollBox): void {
    this.lastKnownTop = box.scrollTop;
    if (this.programmatic) {
      this.programmatic = false;
      return;
    }
    this.pinned = computePinned(box);
    if (this.pinned) {
      this.setJump(false);
    }
  }"""
new = """  userScroll(box: ScrollBox): void {
    const top = box.scrollTop;
    this.lastKnownTop = top;
    if (this.programmatic) {
      // Arrived at the programmatic target: this event is the flight itself.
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
  }"""
assert old in s, 'userScroll'
s = s.replace(old, new); W()

# 4. jumpToLatest re-anchors instantly (the same path as reduced motion; a
#    one-event programmatic scroll keeps the origin check exact).
old = """  jumpToLatest(box: ScrollBox): void {
    this.pinned = true;
    this.setJump(false);
    this.programmatic = true;
    this.scrollTo(box, box.scrollHeight, 'smooth');
  }"""
new = """  jumpToLatest(box: ScrollBox): void {
    this.pinned = true;
    this.setJump(false);
    this.programmatic = true;
    this.scrollTo(box, box.scrollHeight);
  }"""
assert old in s, 'jump'
s = s.replace(old, new); W()

print('intent ok')
