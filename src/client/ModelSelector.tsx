/**
 * Model selector (Phase 7): groups by provider, keyboard navigable, with
 * separate status chips for stale/unavailable (no dot separators). The
 * selection is always re-validated by the server (INV-18); this control
 * only records intent.
 */
import { useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import { ChevronDown, Check } from 'lucide-react';
import type { ModelGroupDTO } from '@shared/types.js';
import { scheduleIntentPrefetch, cancelIntentPrefetch } from './resource.js';

export interface ModelSelection {
  providerId: string;
  model: string;
}

export interface ModelSelectorProps {
  groups: ModelGroupDTO[];
  selection: ModelSelection | null;
  onSelect: (s: ModelSelection) => void;
  /** True while the first model list is still loading (Phase 8). */
  pending?: boolean;
  /** Phase 11: image attachments are staged — groups without the vision
   *  capability are flagged (the server still rejects the pair). */
  hasImages?: boolean;
}

export function ModelSelector({
  groups,
  selection,
  onSelect,
  pending = false,
  hasImages = false,
}: ModelSelectorProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const [focusIndex, setFocusIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // Flat list of selectable options for keyboard navigation.
  const options = groups.flatMap((g) => g.models.map((m) => ({ group: g, model: m })));
  const selectedIndex = options.findIndex(
    (o) => o.group.providerId === selection?.providerId && o.model === selection?.model,
  );
  const effectiveFocus = focusIndex >= 0 && focusIndex < options.length ? focusIndex : 0;

  useEffect(() => {
    if (!open) return;
    const onDocKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        rootRef.current?.querySelector('button')?.focus();
      }
    };
    const onDocPointer = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onDocKey);
    document.addEventListener('pointerdown', onDocPointer);
    return () => {
      document.removeEventListener('keydown', onDocKey);
      document.removeEventListener('pointerdown', onDocPointer);
    };
  }, [open]);

  const choose = (i: number) => {
    const o = options[i];
    if (!o) return;
    onSelect({ providerId: o.group.providerId, model: o.model });
    setOpen(false);
    rootRef.current?.querySelector('button')?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        setFocusIndex(Math.max(selectedIndex, 0));
        setOpen(true);
      }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setFocusIndex((i) => {
        const next = e.key === 'ArrowDown' ? i + 1 : i - 1;
        if (next < 0) return options.length - 1;
        if (next >= options.length) return 0;
        return next;
      });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(effectiveFocus);
    }
  };

  useEffect(() => {
    if (open && menuRef.current) {
      const focused = menuRef.current.querySelectorAll('.model-option')[effectiveFocus];
      (focused as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' });
    }
  }, [open, effectiveFocus]);

  // Empty state is honest about which of the two it is (Phase 8).
  const label = selection
    ? selection.model
    : options.length === 0
      ? pending
        ? 'Loading…'
        : 'No models available'
      : 'Select model';
  const currentGroup = groups.find((g) => g.providerId === selection?.providerId);
  const busy = options.length === 0;

  let flatIndex = -1;

  return (
    <div className="model-select" ref={rootRef} onKeyDown={onKeyDown}>
      <button
        type="button"
        className="model-select-btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={busy}
        aria-label={`Model: ${label}${currentGroup && currentGroup.stale ? ' (stale)' : ''}`}
        onClick={() => {
          setFocusIndex(Math.max(selectedIndex, 0));
          setOpen((o) => !o);
        }}
      >
        <span>{label}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div className="model-select-menu" role="listbox" aria-label="Models" ref={menuRef}>
          {groups.map((g) => (
            <div key={g.providerId}>
              <div className="model-group-label">
                {g.name}
                {g.stale && <span className="model-status">Stale</span>}
                {g.status === 'unavailable' && (
                  <span className="model-status unavailable">Unavailable</span>
                )}
                {hasImages && g.vision === false && (
                  <span className="model-status novision">Text only</span>
                )}
              </div>
              {g.models.map((m) => {
                flatIndex += 1;
                const i = flatIndex;
                const selected = g.providerId === selection?.providerId && m === selection?.model;
                return (
                  <button
                    key={`${g.providerId}::${m}`}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={`model-option${i === effectiveFocus ? ' focused' : ''}`}
                    onPointerEnter={(e) => {
                      setFocusIndex(i);
                      scheduleIntentPrefetch(e.currentTarget, '/api/models');
                    }}
                    onPointerLeave={(e) => cancelIntentPrefetch(e.currentTarget)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => choose(i)}
                  >
                    <span>{m}</span>
                    {selected && <Check className="check" size={14} aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
