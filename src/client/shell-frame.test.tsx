// @vitest-environment jsdom
/**
 * Static app frame drift test (docs/RESPECTIVE.md): the frame painted by
 * index.html before the bundle loads and the React neutral frame must have
 * the same structure — the first paint can never visibly change when React
 * takes over (INV-32 groundwork).
 */
import { describe, expect, it } from 'vitest';
// Vite resolves this at test-transform time — no node imports needed.
import indexHtml from '../../index.html?raw';
import { render } from '@testing-library/react';
import { App } from './App';

interface NodeShape {
  tag: string;
  id?: string;
  classes: string[];
  ariaLabel?: string;
  ariaBusy?: string;
  dataFrame?: string;
  children: NodeShape[];
}

function shapeOf(el: Element): NodeShape {
  const children = Array.from(el.children).map(shapeOf);
  return {
    tag: el.tagName.toLowerCase(),
    ...(el.id ? { id: el.id } : {}),
    classes: el.getAttribute('class')?.split(/\s+/).filter(Boolean) ?? [],
    ...(el.getAttribute('aria-label') ? { ariaLabel: el.getAttribute('aria-label') ?? '' } : {}),
    ...(el.getAttribute('aria-busy') ? { ariaBusy: el.getAttribute('aria-busy') ?? '' } : {}),
    ...(el.getAttribute('data-frame') ? { dataFrame: el.getAttribute('data-frame') ?? '' } : {}),
    children,
  };
}

function dropFrame(shape: NodeShape): NodeShape {
  // data-frame distinguishes the sources; it is not part of the structure.
  const { dataFrame: _drop, ...rest } = shape;
  void _drop;
  return { ...rest, children: rest.children.map(dropFrame) };
}

function parseHtml(html: string): NodeShape {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const root = doc.querySelector('#root');
  if (!root || !root.firstElementChild) throw new Error('no #root content');
  return shapeOf(root.firstElementChild);
}

describe('static app frame (no-flash, INV-32 groundwork)', () => {
  it('index.html carries a static frame inside #root', () => {
    const frame = parseHtml(indexHtml);
    expect(frame.tag).toBe('main');
    expect(frame.classes).toContain('app-shell');
  });

  it('the React neutral frame matches the static frame structure exactly', async () => {
    const staticFrame = dropFrame(parseHtml(indexHtml));

    // The React unknown-auth render (session fetch never resolves).
    const controlled = new Promise<Response>(() => {});
    globalThis.fetch = (() => controlled) as typeof fetch;
    const { container, unmount } = render(<App />);
    const reactFrame = dropFrame(shapeOf(container.querySelector('.app-shell') as Element));
    unmount();

    expect(JSON.stringify(reactFrame, null, 2)).toBe(JSON.stringify(staticFrame, null, 2));
  });
});
