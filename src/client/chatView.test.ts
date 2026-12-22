import { describe, expect, it } from 'vitest';
import { dayGroup, spacerHeight, thoughtLabel } from './chatView.js';

describe('push-up spacer', () => {
  it('fills the view below a short turn and is never negative', () => {
    expect(spacerHeight(600, 100)).toBe(500);
    expect(spacerHeight(600, 600)).toBe(0);
    expect(spacerHeight(600, 900)).toBe(0);
  });
});

describe('thoughtLabel', () => {
  it('rounds to whole seconds, at least one', () => {
    expect(thoughtLabel(0.2)).toBe('Thought for 1s');
    expect(thoughtLabel(4.4)).toBe('Thought for 4s');
    expect(thoughtLabel(undefined)).toBe('Thought');
  });
});

describe('dayGroup', () => {
  it('splits by local calendar day', () => {
    const now = new Date(2026, 11, 22, 12);
    expect(dayGroup(new Date(2026, 11, 22, 0, 1).toISOString(), now)).toBe('Today');
    expect(dayGroup(new Date(2026, 11, 21, 23).toISOString(), now)).toBe('Yesterday');
    expect(dayGroup(new Date(2026, 11, 19).toISOString(), now)).toBe('Earlier');
  });
});
