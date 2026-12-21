import { useState, type ReactElement } from 'react';
import { FileText, Image as ImageIcon } from 'lucide-react';
import type { AttachmentDTO } from '../shared/types.js';

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Lines shown before the "Show more" expansion (Phase 15). */
const PREVIEW_LINES = 40;

/**
 * Phase 15 inline preview: images render inline (the thumb links to the
 * served blob); text/code files render a collapsible preview fetched on
 * demand; anything else (and missing blobs) stays a download chip.
 */
export function AttachmentView({ attachment }: { attachment: AttachmentDTO }): ReactElement {
  const [text, setText] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [failed, setFailed] = useState(false);

  if (attachment.missing) {
    return (
      <span className="attachment-chip missing" title="This attachment is no longer available">
        <FileText size={13} aria-hidden="true" />
        Missing attachment
      </span>
    );
  }

  const url = `/api/attachments/${attachment.id}/content`;

  if (attachment.kind === 'image') {
    return (
      <a
        className="attachment-thumb-link"
        href={url}
        target="_blank"
        rel="noreferrer"
        title={attachment.filename}
      >
        <img className="attachment-thumb" src={url} alt={attachment.filename} loading="lazy" />
      </a>
    );
  }

  // Text/code: the preview loads once, on first open ("fetched on demand,
  // not preloaded"). The summary carries the file type + size; the expanded
  // body carries the line count.
  const lines = text === null ? [] : text.split('\n');
  const shown = expanded ? lines : lines.slice(0, PREVIEW_LINES);
  const isCode =
    /\.[a-z0-9]+$/i.test(attachment.filename) &&
    !/\.(txt|text|log|md|markdown)$/i.test(attachment.filename);

  return (
    <details
      className="attachment-preview"
      onToggle={(e) => {
        const open = (e.currentTarget as HTMLDetailsElement).open;
        if (open && text === null && !failed) {
          fetch(url)
            .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
            .then(setText)
            .catch(() => setFailed(true));
        }
        if (!open) setExpanded(false);
      }}
    >
      <summary className="attachment-preview-summary">
        {isCode ? (
          <FileText size={13} aria-hidden="true" />
        ) : (
          <ImageIcon size={13} aria-hidden="true" />
        )}
        <span className="attachment-chip-name">{attachment.filename}</span>
        <span className="attachment-chip-size">
          {text === null
            ? formatBytes(attachment.size)
            : `${lines.length} lines · ${formatBytes(attachment.size)}`}
        </span>
      </summary>
      {failed && <p className="attachment-preview-error">Preview unavailable.</p>}
      {text !== null && !failed && (
        <>
          <pre className="attachment-preview-body">
            <code>{shown.join('\n')}</code>
          </pre>
          {lines.length > PREVIEW_LINES && (
            <button
              type="button"
              className="attachment-preview-more"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? 'Show less' : `Show more (${lines.length - PREVIEW_LINES} more lines)`}
            </button>
          )}
        </>
      )}
      <a className="attachment-chip" href={url} download={attachment.filename}>
        Download
      </a>
    </details>
  );
}
