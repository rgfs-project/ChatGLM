// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AttachmentView } from './AttachmentView';
import type { AttachmentDTO } from '../shared/types.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const att = (over: Partial<AttachmentDTO>): AttachmentDTO => ({
  id: 'a1',
  filename: 'notes.txt',
  mediaType: 'text/plain',
  kind: 'text',
  size: 1234,
  missing: false,
  ...over,
});

/** jsdom does not fire the toggle event on summary clicks; dispatch it. */
function openPreview(name: string): void {
  const details = screen.getByText(name).closest('details') as HTMLDetailsElement;
  details.open = true;
  fireEvent(details, new Event('toggle'));
}

describe('AttachmentView (Phase 15 inline preview)', () => {
  it('a text file previews on demand: fetched on first open, truncated with Show more', async () => {
    const manyLines = Array.from({ length: 120 }, (_, i) => `line ${i + 1}`).join('\n');
    const fetchMock = vi.fn(() => Promise.resolve(new Response(manyLines, { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);

    render(<AttachmentView attachment={att({})} />);
    // Not preloaded: nothing fetched before the user opens it.
    expect(fetchMock).not.toHaveBeenCalled();

    openPreview('notes.txt');
    await waitFor(() => {
      expect(screen.getByText(/120 lines/)).toBeTruthy();
    });
    // Truncated at 40 lines with a Show more control.
    expect(screen.getByText(/120 lines/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /show more/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /show more/i }));
    const body = document.querySelector('.attachment-preview-body')!;
    expect(body.textContent).toContain('line 120');
  });

  it('a failed preview fetch shows the error state, not a broken image', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('', { status: 404 }))),
    );
    render(<AttachmentView attachment={att({ filename: 'gone.md' })} />);
    openPreview('gone.md');
    await waitFor(() => {
      expect(screen.getByText('Preview unavailable.')).toBeTruthy();
    });
  });

  it('an image renders inline (lazy) and links to the blob', () => {
    const { container } = render(
      <AttachmentView
        attachment={att({ kind: 'image', mediaType: 'image/png', filename: 'pic.png' })}
      />,
    );
    const img = container.querySelector('img')!;
    expect(img.getAttribute('loading')).toBe('lazy');
    expect(img.getAttribute('src')).toContain('/api/attachments/a1/content');
  });

  it('the summary carries the line count; json/csv preview as text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('a,b\n1,2', { status: 200 }))),
    );
    render(<AttachmentView attachment={att({ filename: 'data.csv' })} />);
    openPreview('data.csv');
    await waitFor(() => {
      expect(screen.getByText(/2 lines/)).toBeTruthy();
    });
  });
});
