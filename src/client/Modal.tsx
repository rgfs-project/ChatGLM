/**
 * Modal (Phase 7): focus-trapped dialog. No open/close animation — the
 * dialog is there or not (docs/RESPECTIVE.md). Focus returns to the trigger
 * on close (INV-30). Rendered through a portal so ancestors can never
 * clip it.
 */
import type { ReactNode } from 'react';
import { useEffect, useRef } from 'react';
import type { JSX } from 'react';
import { createPortal } from 'react-dom';
import { trapFocus } from './focus.js';

export interface ModalProps {
  title: string;
  open: boolean;
  onClose: () => void;
  children?: ReactNode;
}

export function Modal({ title, open, onClose, children }: ModalProps): JSX.Element | null {
  const containerRef = useRef<HTMLDivElement>(null);
  const releaseRef = useRef<(() => void) | null>(null);
  const returnToRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) {
      releaseRef.current?.();
      releaseRef.current = null;
      return;
    }
    returnToRef.current = document.activeElement as HTMLElement | null;
    const container = containerRef.current;
    if (container) {
      releaseRef.current = trapFocus(container, returnToRef.current);
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      releaseRef.current?.();
      releaseRef.current = null;
    };
  }, [open, onClose]);

  if (!open) return null;
  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal" ref={containerRef} role="dialog" aria-modal="true" aria-label={title}>
        {children}
      </div>
    </div>,
    document.body,
  );
}
