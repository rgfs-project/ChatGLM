// @vitest-environment jsdom
/**
 * INV-22: rendered Markdown never executes script or HTML. Raw HTML is not
 * rendered by construction (react-markdown), javascript:/data: URLs are
 * stripped by the URL transform, and code fences are inert text.
 */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Markdown } from './Markdown';

function html(container: HTMLElement): string {
  return container.innerHTML;
}

describe('Markdown safety (INV-22)', () => {
  it('raw <script> never renders or executes', () => {
    const { container } = render(<Markdown text={'Hello <script>alert(1)</script> world'} />);
    expect(container.querySelector('script')).toBeNull();
    expect(html(container)).not.toContain('<script');
    expect(screen.getByText(/hello/i)).toBeTruthy();
  });

  it('<img onerror> never renders as an element', () => {
    const { container } = render(<Markdown text={'<img src=x onerror="alert(1)">'} />);
    expect(container.querySelector('img')).toBeNull();
    // Raw HTML is skipped and shown as escaped text — inert either way.
    expect(html(container)).not.toContain('<img');
    expect(html(container)).toContain('&lt;img');
  });

  it('javascript: links are stripped, https links survive with rel', () => {
    const { container } = render(
      <Markdown text={'[click](javascript:alert(1)) and [site](https://example.com)'} />,
    );
    const links = container.querySelectorAll('a');
    expect(links.length).toBe(2);
    const hrefs = Array.from(links).map((a) => a.getAttribute('href'));
    expect(hrefs[0]).not.toBe('javascript:alert(1)');
    expect(hrefs).toContain('https://example.com');
    for (const a of links) {
      expect(a.getAttribute('rel')).toBe('noopener noreferrer');
      expect(a.getAttribute('target')).toBe('_blank');
    }
  });

  it('data: URLs are stripped', () => {
    const { container } = render(
      <Markdown text={'[x](data:text/html,<script>alert(1)</script>)'} />,
    );
    const a = container.querySelector('a');
    expect(a?.getAttribute('href')).not.toContain('data:');
  });

  it('HTML inside code fences is inert text, never elements', () => {
    const { container } = render(<Markdown text={'```\n<img src=x onerror="alert(1)">\n```'} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('pre code')?.textContent).toContain('<img');
    expect(html(container)).not.toMatch(/<img [^>]*onerror/);
  });

  it('inline HTML in a paragraph is dropped, not interpreted', () => {
    const { container } = render(<Markdown text={'before <b>bold</b> after'} />);
    expect(container.querySelector('b')).toBeNull();
    expect(screen.getByText(/before/i)).toBeTruthy();
  });

  it('GFM tables and lists render', () => {
    const { container } = render(
      <Markdown text={'| a | b |\n| --- | --- |\n| 1 | 2 |\n\n- one\n- two'} />,
    );
    expect(container.querySelector('table')).toBeTruthy();
    expect(container.querySelectorAll('li').length).toBe(2);
  });

  it('a code block renders exactly one pre — never nested wrappers', () => {
    const { container } = render(<Markdown text={'```ts\nconst x = 1;\n```'} />);
    expect(container.querySelectorAll('pre').length).toBe(1);
    expect(container.querySelector('pre code')?.textContent).toContain('const x = 1;');
  });

  it('a plain fence (no language) still renders as a block, not inline', () => {
    const { container } = render(<Markdown text={'```\nplain block\n```'} />);
    expect(container.querySelectorAll('pre').length).toBe(1);
    expect(container.querySelector('.inline-code')).toBeNull();
  });
});
