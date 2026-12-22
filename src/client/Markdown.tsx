/**
 * Safe Markdown rendering (Phase 7, INV-22).
 *
 * react-markdown with remark-gfm; raw HTML is disabled by construction
 * (react-markdown never renders it), and the URL transform strips
 * javascript:/data: protocols. Links get rel="noopener noreferrer" and
 * open in a new tab. Code fences render as text inside a real <pre> with
 * in-block horizontal scrolling and a copy button; inline code is inert.
 * Rendering never changes the stored Markdown.
 */
import { memo } from 'react';
import type { JSX } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CopyButton } from './Message.js';

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'xmpp:']);

/** INV-22: javascript:, data:, vbscript:, and other URLs never survive. */
function safeUrlTransform(url: string): string {
  try {
    const parsed = new URL(url, 'http://chatglm.invalid');
    if (parsed.protocol === 'mailto:' || parsed.protocol === 'xmpp:') return url;
    if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) return '';
    return url;
  } catch {
    // Relative URLs and anchors are fine as-is.
    if (/^[/#]/.test(url)) return url;
    return '';
  }
}

interface CodeProps {
  className?: string;
  children?: React.ReactNode;
}

function CodeRenderer({ className, children }: CodeProps): JSX.Element {
  const text = String(children ?? '');
  // Blocks arrive with a language class; plain fences carry a trailing
  // newline (their content spans a line). Inline code has neither.
  const isBlock =
    (typeof className === 'string' && className.startsWith('language-')) || text.includes('\n');
  if (!isBlock) {
    return <code className="inline-code">{text}</code>;
  }
  return (
    <div className="code-block">
      <div className="code-head">
        <span>{/language-([\w+#-]+)/.exec(className ?? '')?.[1] ?? 'Text'}</span>
        <CopyButton text={text.replace(/\n$/, '')} label="Copy code" />
      </div>
      <pre>
        <code className={className}>{text}</code>
      </pre>
    </div>
  );
}

export const Markdown = memo(function Markdown({ text }: { text: string }): JSX.Element {
  return (
    <div className="msg-assistant-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={safeUrlTransform}
        components={{
          a: ({ href, children: linkChildren }) => (
            <a href={href ?? undefined} rel="noopener noreferrer" target="_blank">
              {linkChildren}
            </a>
          ),
          code: CodeRenderer,
          // The code renderer provides its own pre; react-markdown's default
          // wrapper would nest a second one.
          pre: ({ children }) => <>{children}</>,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
