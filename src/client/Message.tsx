import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import type { AttachmentDTO, ConversationMessageDTO } from '@shared/types.js';
import { AttachmentView } from './AttachmentView.js';
import { Markdown } from './Markdown.js';
import { thoughtLabel } from './chatView.js';

export function CopyButton({ text, label }: { text: string; label: string }): JSX.Element {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="icon-btn copy-btn"
      aria-label={label}
      onClick={() => {
        void navigator.clipboard
          .writeText(text)
          .then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })
          .catch(() => {});
      }}
    >
      {copied ? <Check size={18} aria-hidden="true" /> : <Copy size={18} aria-hidden="true" />}
    </button>
  );
}

export function UserMessage({
  content,
  attachments,
}: {
  content: string;
  attachments?: AttachmentDTO[];
}): JSX.Element {
  return (
    <div className="msg msg-user">
      {attachments !== undefined && attachments.length > 0 && (
        <div className="message-attachments">
          {attachments.map((a) => (
            <AttachmentView key={a.id} attachment={a} />
          ))}
        </div>
      )}
      {content !== '' && <div className="bubble">{content}</div>}
    </div>
  );
}

/**
 * Collapsed by default. While the model is still thinking the summary reads
 * "Thinking"; on the first answer token it collapses and shows the duration.
 */
export function Reasoning({
  text,
  thinking,
  seconds,
}: {
  text: string;
  thinking: boolean;
  seconds?: number;
}): JSX.Element {
  const ref = useRef<HTMLDetailsElement>(null);
  const wasThinking = useRef(thinking);
  useEffect(() => {
    if (wasThinking.current && !thinking && ref.current) ref.current.open = false;
    wasThinking.current = thinking;
  }, [thinking]);
  return (
    <details className="reasoning" ref={ref}>
      <summary>
        {thinking ? <span className="think">Thinking</span> : thoughtLabel(seconds)}
      </summary>
      <p className="reasoning-body">{text}</p>
    </details>
  );
}

export function AssistantMessage({
  message,
  seconds,
}: {
  message: ConversationMessageDTO;
  seconds?: number;
}): JSX.Element {
  let extra: ReactNode = null;
  if (message.status !== undefined && message.status !== 'complete') {
    extra = <span className={`status-chip status-${message.status}`}>{message.status}</span>;
  }
  return (
    <div className="msg msg-assistant">
      {message.reasoning !== undefined && (
        <Reasoning text={message.reasoning} thinking={false} seconds={seconds} />
      )}
      <Markdown text={message.content} />
      {extra}
      {message.content !== '' && (
        <div className="msg-actions">
          <CopyButton text={message.content} label="Copy Reply" />
        </div>
      )}
    </div>
  );
}
