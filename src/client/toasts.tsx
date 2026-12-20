/**
 * Toasts (Phase 7): a small notification region. Toasts are there or not —
 * no enter/exit animation (docs/RESPECTIVE.md). The region is a polite
 * live region for screen readers.
 */
import { useEffect, useState } from 'react';
import type { JSX } from 'react';
import { AlertTriangle, Check, Info, X } from 'lucide-react';

export interface Toast {
  id: number;
  variant: 'info' | 'success' | 'error';
  message: string;
}

let nextId = 1;

/** Imperative store: App renders the region; components push toasts. */
const listeners = new Set<(t: Toast[]) => void>();
let toasts: Toast[] = [];

function emit(): void {
  for (const l of listeners) l(toasts);
}

export function toast(message: string, variant: Toast['variant'] = 'info'): void {
  const t: Toast = { id: nextId++, variant, message };
  toasts = [...toasts, t];
  emit();
  // Toasts are informational; auto-expire so they never linger.
  setTimeout(() => {
    toasts = toasts.filter((x) => x.id !== t.id);
    emit();
  }, 5000);
}

export function dismissToast(id: number): void {
  toasts = toasts.filter((x) => x.id !== id);
  emit();
}

const ICONS: Record<Toast['variant'], typeof Info> = {
  info: Info,
  success: Check,
  error: AlertTriangle,
};

export function ToastRegion(): JSX.Element {
  const [current, setCurrent] = useState<Toast[]>(toasts);

  useEffect(() => {
    listeners.add(setCurrent);
    return () => {
      listeners.delete(setCurrent);
    };
  }, []);

  return (
    <div className="toast-region" role="status" aria-live="polite">
      {current.map((t) => {
        const Icon = ICONS[t.variant];
        return (
          <div key={t.id} className={`toast ${t.variant}`}>
            <Icon size={16} aria-hidden="true" />
            <span>{t.message}</span>
            <button className="icon-btn" aria-label="Dismiss" onClick={() => dismissToast(t.id)}>
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
