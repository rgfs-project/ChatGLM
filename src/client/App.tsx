import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  FileText,
  Image as ImageIcon,
  Menu,
  Plus,
  Square,
  X,
} from 'lucide-react';
import type {
  AttachmentDTO,
  AttachmentMetaDTO,
  ConversationMessageDTO,
  ConversationSummaryDTO,
  GenerationState,
  ModelGroupDTO,
} from '@shared/types.js';
import { api, ApiError, deleteAttachment, fetchSession, uploadAttachment } from './api.js';
import { clearResourceCache, setUnauthorizedHandler, useResource } from './resource.js';
import { ErrorBoundary } from './ErrorBoundary.js';
import { AdminPanel, type AdminView } from './AdminPanel.js';
import type { SessionUser } from './Auth.js';
import { LoginScreen } from './Auth.js';
import { Modal } from './Modal.js';
import { ModelSelector, type ModelSelection } from './ModelSelector.js';
import { ToastRegion, toast } from './toasts.js';

import { focusFirstNav, focusMain, focusTranscript, trapFocus } from './focus.js';
import { Sidebar } from './Sidebar.js';
import { SettingsPanel } from './Settings.js';
import { ConversationMenu } from './ConversationMenu.js';
import { AssistantMessage, Reasoning, UserMessage } from './Message.js';
import { formatBytes, spacerHeight } from './chatView.js';
import { applyTheme, readTheme, watchSystemTheme } from './theme.js';

/** Optimistic user message (Phase 8): shown instantly, reconciled by the
 * server's userMessageId from the 202, rolled back on failure. */
interface OptimisticMessage {
  conversationId: string;
  tempId: string;
  content: string;
  serverId?: string;
  /** Phase 11: staged attachment DTOs painted instantly with the bubble. */
  attachments?: AttachmentDTO[];
}

/** One staged composer attachment (Phase 11): uploading → ready, or removed
 *  on error (the toast carries the type/size/quota reason). */
interface StagedAttachment {
  key: string;
  name: string;
  status: 'uploading' | 'ready';
  /** Upload progress, 0..1. */
  progress: number;
  meta?: AttachmentMetaDTO;
  abort: () => void;
}

const MAX_STAGED = 10;
const REJECTED_EXTS = /\.(svg|html?)$/i;

let optimisticCounter = 0;

interface LiveGeneration {
  id: string;
  state: GenerationState;
  content: string;
  reasoning: string;
  error?: string;
  /** The id the server persists this reply under: retires the live block
   * the moment the durable copy is painted, so text is never doubled. */
  assistantMessageId?: string;
  /** Phase 16: the tool activity (what was searched, what was found). */
  toolCalls?: Array<{ name: string; summary: string }>;
}

function isTerminal(state: GenerationState): boolean {
  return (
    state === 'completed' || state === 'cancelled' || state === 'failed' || state === 'timed_out'
  );
}

type AuthState =
  { kind: 'unknown' } | { kind: 'unauthenticated' } | { kind: 'authenticated'; user: SessionUser };

export function App() {
  const [auth, setAuth] = useState<AuthState>({ kind: 'unknown' });
  const [showSettings, setShowSettings] = useState(false);
  // Phase 9: the admin section lives in the same shell; leaving it returns
  // to the conversation (and vice versa) without losing state.
  const [adminView, setAdminView] = useState<AdminView | null>(null);
  // Expanded labelled sidebar by default; collapses to an icon rail.
  const [sidebarMode, setSidebarMode] = useState<'rail' | 'expanded'>('expanded');
  // Phase 10: below the 820px breakpoint the sidebar is a modal drawer.
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [isDrawerLayout, setIsDrawerLayout] = useState(
    () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(max-width: 819px)').matches,
  );
  const [activeId, setActiveId] = useState<string | null>(null);
  const [live, setLive] = useState<LiveGeneration | null>(null);
  const [optimistic, setOptimistic] = useState<OptimisticMessage | null>(null);
  const [input, setInput] = useState('');
  // Phase 11: staged attachments + the hidden file input.
  const [staged, setStaged] = useState<StagedAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [renaming, setRenaming] = useState<ConversationSummaryDTO | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleting, setDeleting] = useState<ConversationSummaryDTO | null>(null);
  // Phase 14: streaming announcements (one polite live region). The state
  // machine's transitions, not the tokens, drive it.
  const [genAnnouncement, setGenAnnouncement] = useState('');
  const prevLiveRef = useRef<LiveGeneration | null>(null);
  const esRef = useRef<EventSource | null>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  // Phase 10: drawer trigger and the inert-marked background pane.
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const chatPaneRef = useRef<HTMLElement>(null);
  const sidebarElementRef = useRef<HTMLElement>(null);

  // Model selection: per conversation, falling back to the user's last.
  const [lastModel, setLastModel] = useState<ModelSelection | null>(null);
  const [modelByConversation, setModelByConversation] = useState<Record<string, ModelSelection>>(
    {},
  );

  // Cold start races the session with models and the conversation list:
  // nothing waits for the session check. A 401 is discarded by the resource
  // layer (auth moves to unauthenticated); painted data is dropped with the
  // path going null so a different user can never see it.
  const unauthenticated = auth.kind === 'unauthenticated';
  const modelsRes = useResource<{
    groups: ModelGroupDTO[];
    defaultModel?: { providerId: string; modelId: string } | null;
  }>(unauthenticated ? null : '/api/models');
  const conversationsRes = useResource<{ conversations: ConversationSummaryDTO[] }>(
    unauthenticated ? null : '/api/conversations',
  );
  const conversationRes = useResource<{
    messages: ConversationMessageDTO[];
    activeGenerationId?: string;
    malformed: boolean;
  }>(unauthenticated || activeId === null ? null : `/api/conversations/${activeId}`);

  const groups = useMemo(() => modelsRes.data?.groups ?? [], [modelsRes.data]);
  const conversations = useMemo(
    () => conversationsRes.data?.conversations ?? [],
    [conversationsRes.data],
  );

  const selection: ModelSelection | null = useMemo(() => {
    const perConvo = activeId !== null ? modelByConversation[activeId] : undefined;
    if (
      perConvo &&
      groups.some((g) => g.providerId === perConvo.providerId && g.models.includes(perConvo.model))
    ) {
      return perConvo;
    }
    if (
      lastModel &&
      groups.some(
        (g) => g.providerId === lastModel.providerId && g.models.includes(lastModel.model),
      )
    ) {
      return lastModel;
    }
    const configured = modelsRes.data?.defaultModel;
    if (
      configured &&
      groups.some(
        (g) => g.providerId === configured.providerId && g.models.includes(configured.modelId),
      )
    ) {
      return { providerId: configured.providerId, model: configured.modelId };
    }
    const firstAvailable = groups.find((g) => g.status === 'available');
    const firstModel = firstAvailable?.models[0];
    return firstAvailable && firstModel
      ? { providerId: firstAvailable.providerId, model: firstModel }
      : null;
  }, [activeId, modelByConversation, lastModel, groups, modelsRes.data]);

  const selectModel = useCallback(
    (s: ModelSelection) => {
      setLastModel(s);
      if (activeId !== null) {
        setModelByConversation((m) => ({ ...m, [activeId]: s }));
      }
    },
    [activeId],
  );

  /* ---------- scrolling: push up on send, never follow the stream ---------- */

  const [showJump, setShowJump] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const spacerRef = useRef<HTMLDivElement>(null);
  /** Set by a send: the newest user message is held at the top. */
  const anchored = useRef(false);
  const needsPush = useRef(false);
  /** Where the reader is, as of the last scroll event. */
  const heldTop = useRef(0);
  const openedRef = useRef<string | null>(null);
  // Reasoning time is not stored server-side: it is known for this page only.
  const thinkingSince = useRef<number | null>(null);
  const [liveSeconds, setLiveSeconds] = useState<number | undefined>(undefined);
  const [thoughtSeconds, setThoughtSeconds] = useState<Record<string, number>>({});

  /** How far the real content (not the spacer) extends below the view. */
  const updateJump = useCallback(() => {
    const el = transcriptRef.current;
    if (!el) return;
    const spacer = spacerRef.current?.offsetHeight ?? 0;
    setShowJump(el.scrollHeight - spacer - el.scrollTop - el.clientHeight > 24);
  }, []);

  const toBottom = useCallback((smooth: boolean) => {
    const el = transcriptRef.current;
    if (!el) return;
    let top = el.scrollHeight - (spacerRef.current?.offsetHeight ?? 0) - el.clientHeight;
    // A short pushed-up turn stays at the top rather than sliding back down.
    const users = el.querySelectorAll<HTMLElement>('.msg-user');
    const anchor = anchored.current ? users[users.length - 1] : undefined;
    if (anchor) {
      const anchorTop =
        el.scrollTop + anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - 24;
      top = Math.max(top, anchorTop);
    }
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top, behavior: smooth && !reducedMotion() ? 'smooth' : 'auto' });
    } else {
      el.scrollTop = top;
    }
  }, []);

  const layoutTurn = useCallback(() => {
    const el = transcriptRef.current;
    const content = contentRef.current;
    const spacer = spacerRef.current;
    if (!el || !content || !spacer) return;
    const users = content.querySelectorAll<HTMLElement>('.msg-user');
    const anchor = anchored.current ? users[users.length - 1] : undefined;
    if (!anchor) {
      spacer.style.height = '0px';
      updateJump();
      return;
    }
    const gap = 24;
    const turn = spacer.getBoundingClientRect().top - anchor.getBoundingClientRect().top;
    spacer.style.height = `${spacerHeight(el.clientHeight - gap * 2, turn)}px`;
    // Swapping the live reply for the saved one shortens the content for a
    // moment, and the browser pulls the view up with it. Put it back.
    if (!needsPush.current && el.scrollTop < heldTop.current) el.scrollTop = heldTop.current;
    if (needsPush.current) {
      needsPush.current = false;
      const top =
        el.scrollTop + anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - gap;
      if (typeof el.scrollTo === 'function') {
        el.scrollTo({ top, behavior: reducedMotion() ? 'auto' : 'smooth' });
      } else {
        el.scrollTop = top;
      }
    }
    updateJump();
  }, [updateJump]);

  useLayoutEffect(() => {
    layoutTurn();
    // A freshly opened conversation starts at its latest message.
    if (
      activeId !== null &&
      openedRef.current !== activeId &&
      conversationRes.data !== undefined &&
      !anchored.current
    ) {
      openedRef.current = activeId;
      toBottom(false);
      updateJump();
    }
  });

  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === 'undefined') return;
    // Images, previews and opened reasoning change height without a render.
    const observer = new ResizeObserver(() => layoutTurn());
    observer.observe(content);
    window.addEventListener('resize', layoutTurn);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', layoutTurn);
    };
  }, [layoutTurn, auth.kind, adminView]);

  // Time the reasoning: from its first token to the first answer token.
  useEffect(() => {
    if (!live || live.id === 'pending') return;
    if (live.reasoning !== '' && live.content === '' && thinkingSince.current === null) {
      thinkingSince.current = Date.now();
    }
    if (live.content !== '' && thinkingSince.current !== null) {
      const seconds = (Date.now() - thinkingSince.current) / 1000;
      thinkingSince.current = null;
      setLiveSeconds(seconds);
      const id = live.assistantMessageId;
      if (id !== undefined) setThoughtSeconds((all) => ({ ...all, [id]: seconds }));
    }
  }, [live]);

  useEffect(() => {
    applyTheme(readTheme());
    return watchSystemTheme();
  }, []);

  /* ---------- responsive shell (Phase 10) ---------- */

  // The breakpoint is CSS's (820px); this mirror only drives what CSS cannot
  // express: whether the drawer trigger renders and whether the drawer
  // behaviors (trap, inert, dismissal) are active. Crossing back to the
  // desktop layout closes a drawer that would otherwise be stranded.
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 819px)');
    const onChange = () => {
      setIsDrawerLayout(mq.matches);
      if (!mq.matches) setDrawerOpen(false);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Open drawer = modal: the chat pane is inert (background content is not
  // focusable, clickable, or exposed to assistive tech), Tab cycles inside
  // the sidebar, Escape and the backdrop dismiss, and focus returns to the
  // menu trigger. Cleanup order matters: inert must lift before the trap
  // restores focus, or the restore would land on an inert element.
  useEffect(() => {
    if (!drawerOpen || !isDrawerLayout) return;
    const sidebar = sidebarElementRef.current;
    const pane = chatPaneRef.current;
    if (!sidebar || !pane) return;
    pane.setAttribute('inert', '');
    const release = trapFocus(sidebar, menuBtnRef.current);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawerOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => {
      pane.removeAttribute('inert');
      release();
      document.removeEventListener('keydown', onKey);
    };
  }, [drawerOpen, isDrawerLayout]);

  // iOS Safari keyboard: interactive-widget=resizes-content is not supported
  // and 100dvh cannot follow the visual viewport, so CSS alone would leave
  // the composer behind the keyboard. While a keyboard visibly shrinks the
  // visual viewport (and the user has not pinch-zoomed), pin the app height
  // to it via html[data-keyboard] + --vv-h. Chromium/Android never enters
  // the branch: resizes-content already shrinks the layout viewport, so the
  // inset stays ~0.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const apply = () => {
      const root = document.documentElement;
      const inset = window.innerHeight - vv.height - vv.offsetTop;
      const keyboardOpen = vv.scale <= 1 && inset > 60;
      if (keyboardOpen) {
        root.setAttribute('data-keyboard', '');
        root.style.setProperty('--vv-h', `${vv.height}px`);
      } else {
        root.removeAttribute('data-keyboard');
        root.style.removeProperty('--vv-h');
      }
    };
    vv.addEventListener('resize', apply);
    vv.addEventListener('scroll', apply);
    return () => {
      vv.removeEventListener('resize', apply);
      vv.removeEventListener('scroll', apply);
      document.documentElement.removeAttribute('data-keyboard');
      document.documentElement.style.removeProperty('--vv-h');
    };
  }, []);

  /* ---------- auth ---------- */

  useEffect(() => {
    fetchSession()
      .then((s) => {
        if (s.authenticated && s.user) setAuth({ kind: 'authenticated', user: s.user });
        else setAuth({ kind: 'unauthenticated' });
      })
      .catch(() => setAuth({ kind: 'unauthenticated' }));
    return () => esRef.current?.close();
  }, []);

  const wrap = <T,>(p: Promise<T>): Promise<T> =>
    p.catch((err: unknown) => {
      if (err instanceof ApiError && err.isUnauthenticated) {
        handleUnauthenticated({ fromLogout: false });
      }
      throw err;
    });

  /**
   * One auth-loss path for the whole app. Expiry keeps the open
   * conversation id and the composer draft in memory — after re-login the
   * user returns to the same conversation with the draft intact. Explicit
   * logout clears both and every cached datum: the next user starts clean.
   */
  const handleUnauthenticated = useCallback(({ fromLogout }: { fromLogout: boolean }) => {
    clearResourceCache();
    if (fromLogout) {
      setActiveId(null);
      setInput('');
    }
    setLive(null);
    setOptimistic(null);
    setAuth({ kind: 'unauthenticated' });
  }, []);

  // Any 401 anywhere in the resource layer lands here exactly once.
  useEffect(() => {
    setUnauthorizedHandler(() => handleUnauthenticated({ fromLogout: false }));
    return () => setUnauthorizedHandler(null);
  }, [handleUnauthenticated]);

  /* ---------- generation observation ---------- */

  const openConversation = useCallback((id: string) => {
    setDrawerOpen(false); // Phase 10: picking a chat dismisses the drawer.
    esRef.current?.close();
    esRef.current = null;
    setLive(null);
    anchored.current = false;
    openedRef.current = null;
    setActiveId(id);
    requestAnimationFrame(() => focusTranscript());
  }, []);

  /**
   * Observes a generation stream. Reconnects are the browser's job: it
   * re-sends Last-Event-ID and the server replays or resyncs (INV-20); the
   * client never deduplicates. `snapshot`/`resync` both carry the full
   * state, reconciled by generation id.
   */
  const observe = useCallback(
    (generationId: string, assistantMessageId?: string) => {
      esRef.current?.close();
      setLive({
        id: generationId,
        state: 'pending',
        content: '',
        reasoning: '',
        assistantMessageId,
      });
      const es = new EventSource(`/api/generations/${generationId}/stream`);
      esRef.current = es;
      const replace = (snap: {
        state: GenerationState;
        content: string;
        reasoning: string;
        error?: string;
        assistantMessageId?: string;
      }) => {
        setLive((prev) =>
          prev && prev.id === generationId
            ? {
                id: generationId,
                ...snap,
                assistantMessageId: snap.assistantMessageId ?? prev.assistantMessageId,
              }
            : prev,
        );
      };
      es.addEventListener('snapshot', (e) => {
        replace(JSON.parse((e as MessageEvent).data));
      });
      es.addEventListener('resync', (e) => {
        replace(JSON.parse((e as MessageEvent).data));
      });
      es.addEventListener('delta', (e) => {
        const d = JSON.parse((e as MessageEvent).data) as { content?: string; reasoning?: string };
        setLive((prev) =>
          prev && prev.id === generationId
            ? {
                ...prev,
                content: prev.content + (d.content ?? ''),
                reasoning: prev.reasoning + (d.reasoning ?? ''),
              }
            : prev,
        );
      });
      // Phase 16: the tool activity — what was searched and what was found.
      es.addEventListener('tool', (e) => {
        const d = JSON.parse((e as MessageEvent).data) as {
          name: string;
          summary: string;
        };
        setLive((prev) =>
          prev && prev.id === generationId
            ? { ...prev, toolCalls: [...(prev.toolCalls ?? []), d] }
            : prev,
        );
      });
      es.addEventListener('done', (e) => {
        const d = JSON.parse((e as MessageEvent).data) as {
          state: GenerationState;
          error?: string;
        };
        es.close();
        esRef.current = null;
        setLive((prev) =>
          prev && prev.id === generationId ? { ...prev, state: d.state, error: d.error } : null,
        );
        void conversationsRes.reload();
        void conversationRes.reload();
      });
      es.onerror = () => {
        if (es.readyState === EventSource.CLOSED) {
          es.close();
          if (esRef.current === es) esRef.current = null;
          setLive((prev) => {
            if (prev && prev.id === generationId && isTerminal(prev.state)) return prev;
            void conversationRes.reload();
            return null;
          });
        }
      };
    },
    [conversationRes, conversationsRes],
  );

  // Resume observation after a reload when the conversation has an active
  // generation (discovered from the server, never from client state).
  useEffect(() => {
    const gen = conversationRes.data?.activeGenerationId;
    if (gen && (!live || live.id !== gen)) observe(gen);
  }, [conversationRes.data?.activeGenerationId]); // eslint-disable-line react-hooks/exhaustive-deps

  // A terminal live block retires as soon as the durable copy of its reply
  // is painted from the conversation — the text never exists twice, and the
  // handover has no flash.
  useEffect(() => {
    if (!live || !isTerminal(live.state) || !live.assistantMessageId) return;
    const arrived = (conversationRes.data?.messages ?? []).some(
      (m) => m.id === live.assistantMessageId,
    );
    if (arrived) setLive(null);
  }, [live, conversationRes.data]);

  // The optimistic user message retires once its durable id is painted.
  useEffect(() => {
    if (!optimistic?.serverId) return;
    const arrived = (conversationRes.data?.messages ?? []).some(
      (m) => m.id === optimistic.serverId,
    );
    if (arrived) setOptimistic(null);
  }, [optimistic, conversationRes.data]);

  /* ---------- conversations ---------- */

  // Home only: the conversation is created by the first send, so unused
  // chats are never saved.
  const newConversation = () => {
    esRef.current?.close();
    esRef.current = null;
    setLive(null);
    anchored.current = false;
    openedRef.current = null;
    setActiveId(null);
    requestAnimationFrame(() =>
      document.querySelector<HTMLTextAreaElement>('.composer-input')?.focus(),
    );
  };

  const submitRename = () => {
    const target = renaming;
    if (!target || !renameValue.trim()) return;
    wrap(
      api<never>(`/api/conversations/${target.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: renameValue.trim() }),
      }),
    )
      .then(() => {
        setRenaming(null);
        void conversationsRes.reload();
        void conversationRes.reload();
        toast('Renamed', 'success');
      })
      .catch((e: Error) => toast(e.message, 'error'));
  };

  const confirmDelete = () => {
    const target = deleting;
    if (!target) return;
    wrap(api<never>(`/api/conversations/${target.id}`, { method: 'DELETE' }))
      .then(() => {
        setDeleting(null);
        if (activeId === target.id) {
          setActiveId(null);
          setLive(null);
        }
        void conversationsRes.reload();
        toast('Deleted', 'success');
      })
      .catch((e: Error) => toast(e.message, 'error'));
  };

  const closeSettings = useCallback(() => setShowSettings(false), []);

  const logout = () => {
    wrap(api<{ ok: boolean }>('/api/auth/logout', { method: 'POST' })).then(() => {
      handleUnauthenticated({ fromLogout: true });
    });
  };

  /* ---------- composer ---------- */

  const generating = live !== null && !isTerminal(live.state);
  const activeConversation = conversations.find((c) => c.id === activeId);
  const messages = conversationRes.data?.messages;
  const malformedActive =
    activeConversation !== undefined && activeConversation.malformed && messages === undefined;

  /* ---------- attachments (Phase 11) ---------- */

  // Stages files: quick client-side hints (SVG/HTML, the 10-per-message
  // format cap), then upload with progress. Type/size/quota rejections
  // come back from the server and surface as toasts; failed chips are
  // dropped (nothing was stored).
  const addFiles = (files: FileList | File[]) => {
    if (generating) return;
    // Client-side hints only (the server re-validates everything): cap at
    // the format's 10, refuse SVG/HTML and empty files up front.
    const accepted: File[] = [];
    for (const file of Array.from(files)) {
      if (staged.length + accepted.length >= MAX_STAGED) {
        toast(`At most ${MAX_STAGED} attachments per message`, 'error');
        break;
      }
      if (REJECTED_EXTS.test(file.name)) {
        toast(`"${file.name}" — SVG and HTML files aren't supported`, 'error');
        continue;
      }
      if (file.size === 0) {
        toast(`"${file.name}" is empty`, 'error');
        continue;
      }
      accepted.push(file);
    }
    if (accepted.length === 0) return;
    // Uploads start OUTSIDE any state updater (Strict Mode double-invokes
    // updater functions; each upload must start exactly once).
    const entries: StagedAttachment[] = accepted.map((file) => {
      const key = `att-${(optimisticCounter += 1)}`;
      const { promise, abort } = uploadAttachment(file, (fraction) => {
        setStaged((cur) => cur.map((a) => (a.key === key ? { ...a, progress: fraction } : a)));
      });
      const entry: StagedAttachment = {
        key,
        name: file.name,
        status: 'uploading',
        progress: 0,
        abort,
      };
      void promise
        .then((meta) => {
          setStaged((cur) => cur.map((a) => (a.key === key ? { ...a, status: 'ready', meta } : a)));
        })
        .catch((e: Error) => {
          // Nothing was stored server-side; the toast carries the
          // type/size/quota reason.
          setStaged((cur) => cur.filter((a) => a.key !== key));
          if (!(e instanceof ApiError) || !e.isUnauthenticated) {
            toast(`${file.name}: ${e.message}`, 'error');
          }
        });
      return entry;
    });
    setStaged((current) => [...current, ...entries]);
  };

  const removeStaged = (key: string) => {
    setStaged((current) => {
      const entry = current.find((a) => a.key === key);
      if (entry === undefined) return current;
      entry.abort();
      // A finished upload is pending server-side: free the quota. Linked
      // attachments can't be deleted (the server rejects those); the chip
      // here is always pre-send, so pending is the only case.
      if (entry.meta !== undefined) {
        void deleteAttachment(entry.meta.id).catch(() => {});
      }
      return current.filter((a) => a.key !== key);
    });
  };

  const stagedUploading = staged.some((a) => a.status === 'uploading');
  const readyAttachments = staged
    .filter((a) => a.status === 'ready' && a.meta !== undefined)
    .map((a) => a.meta!);
  const stagedHasImages = readyAttachments.some((m) => m.kind === 'image');

  /** Starts a generation in `conversationId`: optimistic paint + POST + observe. */
  const startGeneration = (
    conversationId: string,
    sel: ModelSelection,
    text: string,
    attachmentIds: string[],
  ) => {
    anchored.current = true;
    needsPush.current = true;
    openedRef.current = conversationId;
    thinkingSince.current = null;
    setLiveSeconds(undefined);
    // Optimistic user message: painted now, reconciled by the server's
    // userMessageId from the 202, rolled back with the draft on failure.
    setOptimistic({
      conversationId,
      tempId: `tmp-${(optimisticCounter += 1)}`,
      content: text,
      ...(attachmentIds.length > 0
        ? {
            attachments: readyAttachments.map((m): AttachmentDTO => ({
              id: m.id,
              filename: m.filename,
              mediaType: m.mediaType,
              kind: m.kind,
              size: m.size,
              missing: false,
            })),
          }
        : {}),
    });
    setLive({ id: 'pending', state: 'pending', content: '', reasoning: '' });
    wrap(
      api<{
        generationId: string;
        assistantMessageId: string;
        userMessageId: string;
      }>('/api/generations', {
        method: 'POST',
        body: JSON.stringify({
          conversationId,
          providerId: sel.providerId,
          model: sel.model,
          content: text,
          ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        }),
      }),
    )
      .then(({ generationId, assistantMessageId, userMessageId }) => {
        setOptimistic((o) => (o ? { ...o, serverId: userMessageId } : o));
        observe(generationId, assistantMessageId);
      })
      .catch((e: Error) => {
        setOptimistic(null);
        setLive(null);
        setInput(text); // the draft comes back exactly as typed
        setStaged((current) =>
          // Staged chips come back too — the server rejected the send, so
          // every attachment is still pending and reusable.
          current.map((a) => ({ ...a })),
        );
        if (!(e instanceof ApiError) || !e.isUnauthenticated) {
          toast(e.message, 'error');
        }
      });
  };

  const send = () => {
    const text = input.trim();
    if (!text || !selection || !activeId || live || stagedUploading) return;
    const attachmentIds = readyAttachments.map((m) => m.id);
    setInput('');
    setStaged([]);
    startGeneration(activeId, selection, text, attachmentIds);
  };

  // The empty-state composer: creates the conversation, then sends the first
  // message into it (reference: the greeting screen's composer).
  const sendFromEmpty = () => {
    const text = input.trim();
    if (!text || !selection || live || stagedUploading) return;
    const attachmentIds = readyAttachments.map((m) => m.id);
    setInput('');
    setStaged([]);
    wrap(api<{ id: string }>('/api/conversations', { method: 'POST', body: '{}' }))
      .then((c) => {
        void conversationsRes.reload();
        setActiveId(c.id);
        startGeneration(c.id, selection, text, attachmentIds);
      })
      .catch((e: Error) => {
        setInput(text); // the draft comes back exactly as typed
        setStaged((current) => current.map((a) => ({ ...a })));
        if (!(e instanceof ApiError) || !e.isUnauthenticated) {
          toast(e.message, 'error');
        }
      });
  };

  const cancel = () => {
    if (!live || live.id === 'pending') return;
    wrap(api<never>(`/api/generations/${live.id}/cancel`, { method: 'POST' })).catch(() => {});
  };

  // Announce the generation's phase: start, and exactly one final outcome.
  useEffect(() => {
    const prev = prevLiveRef.current;
    prevLiveRef.current = live;
    if (live && !isTerminal(live.state)) {
      if (!prev || isTerminal(prev.state) || prev.id !== live.id) {
        setGenAnnouncement('Assistant is responding');
      }
      return;
    }
    if (live && isTerminal(live.state)) {
      if (!prev || !isTerminal(prev.state)) {
        const word =
          live.state === 'completed'
            ? 'complete'
            : live.state === 'cancelled'
              ? 'cancelled'
              : 'failed';
        setGenAnnouncement(`Response ${word}`);
      }
      return;
    }
    if (!live && prev && !isTerminal(prev.state)) {
      // The live block was replaced by the persisted message (final render).
      setGenAnnouncement('Response complete');
    }
  }, [live]);

  /* ---------- render ---------- */

  // While auth is unknown: the neutral frame only (never the sign-in form,
  // never the signed-in UI). Structure mirrors index.html's static frame.
  if (auth.kind === 'unknown') {
    return (
      <main className="app-shell expanded" aria-busy="true" data-frame="react">
        <aside className="sidebar" id="app-sidebar" aria-label="Sidebar">
          <div className="sidebar-head">
            <span className="brand">ChatGLM</span>
          </div>
          <div className="sidebar-body"></div>
          <div className="sidebar-foot"></div>
        </aside>
        <section className="chat-pane">
          <header className="chat-header">
            <h1 className="chat-title"></h1>
          </header>
          <div className="transcript" id="app-transcript"></div>
          <div className="composer-frame"></div>
        </section>
      </main>
    );
  }

  if (auth.kind === 'unauthenticated') {
    return <LoginScreen onAuthenticated={(user) => setAuth({ kind: 'authenticated', user })} />;
  }

  const generatingHere = generating && activeId !== null;
  const locked = activeId !== null && (malformedActive || generatingHere);
  const home = activeId === null && adminView === null;
  const submit = () => {
    if (activeId) send();
    else sendFromEmpty();
  };
  const startNewChat = () => {
    setDrawerOpen(false);
    setAdminView(null);
    newConversation();
  };
  const rail = !isDrawerLayout && sidebarMode === 'rail';

  const composer = (
    <div
      className={`composer${dragOver ? ' drag-over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        if (e.dataTransfer.files.length > 0) addFiles(e.dataTransfer.files);
      }}
    >
      {staged.length > 0 && (
        <div className="staged-attachments" aria-label="Staged attachments">
          {staged.map((a) => (
            <span
              key={a.key}
              className={`staged-chip${a.status === 'uploading' ? ' uploading' : ''}`}
            >
              {a.meta !== undefined && a.meta.kind === 'image' ? (
                <ImageIcon size={16} aria-hidden="true" />
              ) : (
                <FileText size={16} aria-hidden="true" />
              )}
              <span className="staged-chip-name" title={a.name}>
                {a.name}
              </span>
              {a.status === 'uploading' ? (
                <span className="staged-chip-progress">{Math.round(a.progress * 100)}%</span>
              ) : (
                <span className="staged-chip-size">{formatBytes(a.meta!.size)}</span>
              )}
              <button
                type="button"
                className="staged-chip-remove"
                aria-label={`Remove ${a.name}`}
                onClick={() => removeStaged(a.key)}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      )}
      <textarea
        className="composer-input"
        placeholder="Send a message"
        value={input}
        rows={1}
        disabled={locked}
        aria-label="Message"
        onChange={(e) => setInput(e.target.value)}
        onPaste={(e) => {
          if (e.clipboardData.files.length > 0) {
            e.preventDefault();
            addFiles(e.clipboardData.files);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            submit();
          }
        }}
      />
      <div className="composer-row">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="attach-input"
          aria-hidden="true"
          tabIndex={-1}
          accept=".png,.jpg,.jpeg,.webp,.gif,.txt,.text,.log,.md,.markdown,.csv,.tsv,.json,.jsonl,.ndjson,.yml,.yaml,.toml,.ini,.cfg,.env,.xml,.css,.js,.mjs,.cjs,.jsx,.ts,.tsx,.py,.rb,.go,.rs,.c,.h,.cpp,.hpp,.cc,.cs,.java,.kt,.swift,.php,.sh,.bash,.zsh,.sql,.graphql,.gql,.diff,.patch,image/png,image/jpeg,image/gif,image/webp,text/plain"
          onChange={(e) => {
            if (e.target.files !== null && e.target.files.length > 0) {
              addFiles(e.target.files);
            }
            e.target.value = '';
          }}
        />
        <button
          type="button"
          className="icon-btn attach-btn"
          aria-label="Attach files"
          disabled={locked}
          onClick={() => fileInputRef.current?.click()}
        >
          <Plus size={20} aria-hidden="true" />
        </button>
        <div className="composer-row-end">
          <ModelSelector
            groups={groups}
            selection={selection}
            onSelect={selectModel}
            pending={modelsRes.pending}
            hasImages={stagedHasImages}
          />
          {generatingHere ? (
            <button className="stop-btn" aria-label="Stop" onClick={cancel}>
              <Square size={16} aria-hidden="true" />
            </button>
          ) : (
            <button
              className="send-btn"
              aria-label="Send"
              disabled={!input.trim() || !selection || locked || stagedUploading}
              onClick={submit}
            >
              <ArrowUp size={20} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <ErrorBoundary region="ChatGLM">
      <main
        className={`app-shell ${rail ? 'rail' : 'expanded'}${
          drawerOpen && isDrawerLayout ? ' drawer-open' : ''
        }`}
      >
        {isDrawerLayout && drawerOpen && (
          <div
            className="drawer-backdrop"
            aria-hidden="true"
            onClick={() => setDrawerOpen(false)}
          />
        )}
        <ErrorBoundary region="Sidebar">
          <Sidebar
            ref={sidebarElementRef}
            user={auth.user}
            rail={rail}
            drawer={isDrawerLayout}
            conversations={conversations}
            activeId={adminView === null ? activeId : null}
            pending={conversationsRes.pending}
            error={conversationsRes.error}
            onRetry={() => conversationsRes.reload()}
            onToggle={() => {
              if (rail) {
                setSidebarMode('expanded');
                requestAnimationFrame(() => focusFirstNav());
              } else {
                setSidebarMode('rail');
              }
            }}
            onNewChat={startNewChat}
            onOpen={(id) => {
              setAdminView(null);
              openConversation(id);
              focusMain();
            }}
            onSettings={() => {
              setDrawerOpen(false);
              setShowSettings(true);
            }}
          />
        </ErrorBoundary>

        <ErrorBoundary region="Chat">
          <section className={`chat-pane${home ? ' home' : ''}`} ref={chatPaneRef}>
            <header className="chat-header">
              {isDrawerLayout && (
                <button
                  className="icon-btn menu-btn"
                  aria-label="Open sidebar"
                  aria-expanded={drawerOpen}
                  aria-controls="app-sidebar"
                  ref={menuBtnRef}
                  onClick={() => setDrawerOpen(true)}
                >
                  <Menu size={20} aria-hidden="true" />
                </button>
              )}
              <h1 className="chat-title" data-focus-main="" tabIndex={-1}>
                {adminView !== null
                  ? 'Admin'
                  : activeConversation
                    ? activeConversation.malformed
                      ? 'Corrupted'
                      : activeConversation.title
                    : ''}
              </h1>
              {adminView !== null ? (
                <button className="icon-btn" aria-label="Close" onClick={() => setAdminView(null)}>
                  <X size={20} aria-hidden="true" />
                </button>
              ) : (
                activeConversation && (
                  <ConversationMenu
                    onRename={() => {
                      setRenaming(activeConversation);
                      setRenameValue(activeConversation.malformed ? '' : activeConversation.title);
                    }}
                    onDelete={() => setDeleting(activeConversation)}
                  />
                )
              )}
            </header>

            {adminView !== null ? (
              <AdminPanel view={adminView} onNavigate={setAdminView} />
            ) : (
              <>
                <div
                  className={`transcript${activeId ? '' : ' is-empty'}`}
                  ref={transcriptRef}
                  onScroll={(e) => {
                    heldTop.current = e.currentTarget.scrollTop;
                    updateJump();
                  }}
                  tabIndex={-1}
                  data-focus-transcript=""
                >
                  <div className="transcript-inner" ref={contentRef}>
                    {!activeId && (
                      <div className="empty-state">
                        <h2>Where Should We Begin?</h2>
                      </div>
                    )}
                    {activeId &&
                      messages === undefined &&
                      conversationRes.pending &&
                      !malformedActive && <p className="transcript-loading">Loading…</p>}
                    {activeId &&
                      messages === undefined &&
                      conversationRes.error !== null &&
                      !malformedActive && (
                        <div className="region-error" role="alert">
                          <p className="region-error-title">This chat didn’t load</p>
                          <p className="region-error-region">{conversationRes.error}</p>
                          <button className="btn" onClick={() => conversationRes.reload()}>
                            Try Again
                          </button>
                        </div>
                      )}
                    {malformedActive && (
                      <div className="malformed-note">
                        <h2>This Chat Can’t Be Opened</h2>
                        <p>
                          Its file on disk is damaged, so ChatGLM won’t touch it. You can still
                          delete it.
                        </p>
                        <button
                          className="btn danger"
                          onClick={() => setDeleting(activeConversation ?? null)}
                        >
                          Delete
                        </button>
                      </div>
                    )}
                    {activeId && messages && (
                      <>
                        {messages.map((m) => {
                          // While streaming, the live block owns this reply; the
                          // persisted partial row (server checkpoints) stays hidden.
                          if (live && !isTerminal(live.state) && live.assistantMessageId === m.id) {
                            return null;
                          }
                          if (m.role === 'user') {
                            return (
                              <UserMessage
                                key={m.id}
                                content={m.content}
                                attachments={m.attachments}
                              />
                            );
                          }
                          if (m.role === 'system') {
                            return (
                              <div key={m.id} className="msg msg-system">
                                {m.content}
                              </div>
                            );
                          }
                          return (
                            <AssistantMessage
                              key={m.id}
                              message={m}
                              seconds={thoughtSeconds[m.id]}
                            />
                          );
                        })}
                        {optimistic !== null &&
                          optimistic.conversationId === activeId &&
                          !messages.some((m) => m.id === optimistic.serverId) && (
                            <UserMessage
                              key={optimistic.tempId}
                              content={optimistic.content}
                              attachments={optimistic.attachments}
                            />
                          )}
                        {live && (
                          <div className="live-block msg">
                            {live.toolCalls !== undefined && live.toolCalls.length > 0 && (
                              <p className="live-tools">
                                {live.toolCalls.map((t, i) => (
                                  <span key={i} className="tool-note">
                                    {t.name === 'web_search'
                                      ? 'Searched the web'
                                      : `Tool ${t.name}`}
                                    {t.summary !== '' ? `: ${t.summary}` : ''}
                                  </span>
                                ))}
                              </p>
                            )}
                            {live.reasoning.length > 0 && (
                              <Reasoning
                                text={live.reasoning}
                                thinking={live.content === '' && !isTerminal(live.state)}
                                seconds={liveSeconds}
                              />
                            )}
                            {live.reasoning === '' &&
                              live.content === '' &&
                              !isTerminal(live.state) && (
                                <p className="thinking-wait">
                                  <span className="think">Thinking</span>
                                </p>
                              )}
                            <div className="msg-assistant-body">{live.content}</div>
                          </div>
                        )}
                      </>
                    )}
                    <div ref={spacerRef} aria-hidden="true" />
                  </div>
                </div>

                {showJump && (
                  <div className="jump-row">
                    <button className="jump-latest" onClick={() => toBottom(true)}>
                      <ArrowDown size={16} aria-hidden="true" />
                      Latest
                    </button>
                  </div>
                )}

                {composer}
              </>
            )}
          </section>
        </ErrorBoundary>

        <Modal title="Settings" open={showSettings} onClose={closeSettings}>
          <SettingsPanel
            admin={auth.user.role === 'admin'}
            onClose={closeSettings}
            onAdmin={() => {
              closeSettings();
              setAdminView((v) => v ?? 'users');
            }}
            onLogout={() => {
              closeSettings();
              logout();
            }}
          />
        </Modal>

        <Modal title="Rename chat" open={renaming !== null} onClose={() => setRenaming(null)}>
          <h2>Rename Chat</h2>
          <input
            value={renameValue}
            aria-label="Name"
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitRename();
            }}
          />
          <div className="modal-actions">
            <button className="btn" onClick={() => setRenaming(null)}>
              Cancel
            </button>
            <button className="btn primary" onClick={submitRename}>
              Save
            </button>
          </div>
        </Modal>

        <Modal title="Delete chat" open={deleting !== null} onClose={() => setDeleting(null)}>
          <h2>Delete Chat?</h2>
          <p>This chat and its messages will be removed. This can’t be undone.</p>
          <div className="modal-actions">
            <button className="btn" onClick={() => setDeleting(null)}>
              Cancel
            </button>
            <button className="btn danger" onClick={confirmDelete}>
              Delete
            </button>
          </div>
        </Modal>

        <ToastRegion />
        <div role="status" aria-live="polite" className="visually-hidden">
          {genAnnouncement}
        </div>
      </main>
    </ErrorBoundary>
  );
}

function reducedMotion(): boolean {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}
