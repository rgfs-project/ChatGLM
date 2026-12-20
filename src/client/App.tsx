import { useEffect, useRef, useState } from 'react';
import type {
  ConversationMessageDTO,
  ConversationSummaryDTO,
  GenerationState,
  ModelGroupDTO,
} from '@shared/types.js';
import { api, ApiError, fetchSession } from './api.js';
import type { SessionUser } from './Auth.js';
import { ChangePasswordScreen, LoginScreen } from './Auth.js';

interface LiveGeneration {
  id: string;
  state: GenerationState;
  content: string;
  reasoning: string;
  error?: string;
}

interface ModelSelection {
  providerId: string;
  model: string;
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
  const [showChangePassword, setShowChangePassword] = useState(false);
  const [groups, setGroups] = useState<ModelGroupDTO[]>([]);
  const [selection, setSelection] = useState<ModelSelection | null>(null);
  const [conversations, setConversations] = useState<ConversationSummaryDTO[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ConversationMessageDTO[]>([]);
  const [input, setInput] = useState('');
  const [live, setLive] = useState<LiveGeneration | null>(null);
  const [error, setError] = useState('');
  const esRef = useRef<EventSource | null>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);

  // Polite auto-scroll during streaming: only when the user is already near
  // the bottom, and fully disabled under prefers-reduced-motion so the user
  // keeps control of their scroll position (INV-31).
  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const el = transcriptRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [live?.content, live?.reasoning, messages.length]);

  const refreshConversations = () => {
    api<{ conversations: ConversationSummaryDTO[] }>('/api/conversations')
      .then((b) => setConversations(b.conversations))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : 'Request failed'));
  };

  useEffect(() => {
    // Resolve auth before rendering anything auth-dependent (no flash).
    fetchSession()
      .then((s) => {
        if (s.authenticated && s.user) setAuth({ kind: 'authenticated', user: s.user });
        else setAuth({ kind: 'unauthenticated' });
      })
      .catch(() => setAuth({ kind: 'unauthenticated' }));
    return () => esRef.current?.close();
  }, []);

  useEffect(() => {
    if (auth.kind !== 'authenticated') return;
    api<{ groups: ModelGroupDTO[] }>('/api/models')
      .then((b) => {
        setGroups(b.groups);
        setSelection((prev) => {
          if (
            prev &&
            b.groups.some((g) => g.providerId === prev.providerId && g.models.includes(prev.model))
          ) {
            return prev;
          }
          // Keep the conversation provider/model independent: default to the
          // first model of the first available provider.
          const firstAvailable = b.groups.find((g) => g.status === 'available');
          const firstModel = firstAvailable?.models[0];
          return firstAvailable && firstModel
            ? { providerId: firstAvailable.providerId, model: firstModel }
            : null;
        });
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : 'Request failed'));
    refreshConversations();
  }, [auth.kind]);

  const handleUnauthenticated = () => {
    setAuth({ kind: 'unauthenticated' });
    setActiveId(null);
    setMessages([]);
    setConversations([]);
  };

  const wrap = <T,>(p: Promise<T>): Promise<T> =>
    p.catch((err: unknown) => {
      if (err instanceof ApiError && err.isUnauthenticated) handleUnauthenticated();
      throw err;
    });

  /**
   * Phase 6: observes a generation stream. Reconnects are the browser's
   * job: EventSource re-sends Last-Event-ID and the server replays or
   * resyncs (INV-20) — the client never deduplicates to compensate.
   * `snapshot`/`resync` both carry the full state, reconciled by
   * assistantMessageId.
   */
  const observe = (generationId: string) => {
    esRef.current?.close();
    setLive({ id: generationId, state: 'pending', content: '', reasoning: '' });
    const es = new EventSource(`/api/generations/${generationId}/stream`);
    esRef.current = es;
    const replace = (snap: {
      state: GenerationState;
      content: string;
      reasoning: string;
      error?: string;
    }) => {
      setLive((prev) => {
        if (prev && prev.id !== generationId) return prev;
        return { id: generationId, ...snap };
      });
    };
    es.addEventListener('snapshot', (e) => {
      replace(JSON.parse((e as MessageEvent).data) as Parameters<typeof replace>[0]);
    });
    es.addEventListener('resync', (e) => {
      // Full snapshot: replace the accumulated state, never merge.
      replace(JSON.parse((e as MessageEvent).data) as Parameters<typeof replace>[0]);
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
    es.addEventListener('done', (e) => {
      const d = JSON.parse((e as MessageEvent).data) as { state: GenerationState; error?: string };
      es.close();
      esRef.current = null;
      setLive((prev) =>
        prev && prev.id === generationId ? { ...prev, state: d.state, error: d.error } : null,
      );
      refreshConversations();
      if (activeId) openConversation(activeId);
    });
    es.onerror = () => {
      // A dropped connection is retried by the browser with Last-Event-ID;
      // do not close while the generation may still be running. Only stop
      // once the connection failed permanently or the state is terminal.
      if (es.readyState === EventSource.CLOSED) {
        es.close();
        if (esRef.current === es) esRef.current = null;
        setLive((prev) => {
          if (prev && prev.id === generationId && isTerminal(prev.state)) return prev;
          // The generation record is gone server-side: drop the block and
          // re-read the canonical conversation.
          if (activeId) openConversation(activeId);
          return null;
        });
      }
    };
  };

  const openConversation = (id: string) => {
    esRef.current?.close();
    esRef.current = null;
    setLive(null);
    wrap(
      api<{ messages: ConversationMessageDTO[]; activeGenerationId?: string }>(
        `/api/conversations/${id}`,
      ),
    )
      .then((b) => {
        setMessages(b.messages);
        setActiveId(id);
        setError('');
        // Phase 6: a reload resumes observation of an active generation,
        // discovered from the server (never from client state).
        if (b.activeGenerationId) {
          observe(b.activeGenerationId);
        }
      })
      .catch((e: Error) => setError(e.message));
  };

  const newConversation = () => {
    wrap(api<ConversationSummaryDTO>('/api/conversations', { method: 'POST', body: '{}' }))
      .then((c) => {
        refreshConversations();
        openConversation(c.id);
      })
      .catch((e: Error) => setError(e.message));
  };

  const renameConversation = (id: string) => {
    const title = window.prompt(
      'Rename conversation',
      conversations.find((c) => c.id === id)?.title,
    );
    if (!title) return;
    wrap(
      api<never>(`/api/conversations/${id}`, { method: 'PATCH', body: JSON.stringify({ title }) }),
    )
      .then(() => refreshConversations())
      .catch((e: Error) => setError(e.message));
  };

  const deleteConversation = (id: string) => {
    if (!window.confirm('Delete this conversation? This cannot be undone.')) return;
    wrap(api<never>(`/api/conversations/${id}`, { method: 'DELETE' }))
      .then(() => {
        if (activeId === id) {
          setActiveId(null);
          setMessages([]);
        }
        refreshConversations();
      })
      .catch((e: Error) => setError(e.message));
  };

  const logout = () => {
    wrap(api<{ ok: boolean }>('/api/auth/logout', { method: 'POST' })).then(() => {
      handleUnauthenticated();
    });
  };

  const send = () => {
    const text = input.trim();
    if (!text || !selection || !activeId || live) return;
    setInput('');
    setError('');
    setMessages((ms) => [...ms, { id: `tmp-${Date.now()}`, role: 'user', content: text }]);
    setLive({ id: 'pending', state: 'pending', content: '', reasoning: '' });
    wrap(
      api<{ generationId: string; assistantMessageId: string }>('/api/generations', {
        method: 'POST',
        body: JSON.stringify({
          conversationId: activeId,
          providerId: selection.providerId,
          model: selection.model,
          content: text,
        }),
      }),
    )
      .then(({ generationId }) => {
        observe(generationId);
      })
      .catch((e: Error) => {
        setLive(null);
        setError(e.message);
        refreshConversations();
        if (activeId) openConversation(activeId);
      });
  };

  const cancel = () => {
    if (!live || live.id === 'pending') return;
    // Through the shared wrapper: attaches the CSRF token (INV-16).
    wrap(api<never>(`/api/generations/${live.id}/cancel`, { method: 'POST' })).catch(() => {});
  };

  if (auth.kind === 'unknown') {
    // Neutral frame only: never flash sign-in or app UI while resolving.
    return (
      <main className="app-shell" aria-busy="true">
        <aside className="sidebar" />
        <section className="chat-pane" />
      </main>
    );
  }

  if (auth.kind === 'unauthenticated') {
    return <LoginScreen onAuthenticated={(user) => setAuth({ kind: 'authenticated', user })} />;
  }

  const generating = live !== null && !isTerminal(live.state);

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <div className="sidebar-head">
          <span className="brand">ChatGLM</span>
          <button onClick={newConversation} aria-label="New conversation">
            +
          </button>
        </div>
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        <ul className="conversation-list">
          {conversations.map((c) => (
            <li key={c.id} className={c.id === activeId ? 'active' : ''}>
              <button className="convo-open" onClick={() => openConversation(c.id)}>
                <span className="convo-title">{c.malformed ? '⚠︎ Corrupted' : c.title}</span>
                <span className="convo-meta">{c.messageCount} messages</span>
              </button>
              <span className="convo-actions">
                <button onClick={() => renameConversation(c.id)} aria-label="Rename conversation">
                  ✎
                </button>
                <button onClick={() => deleteConversation(c.id)} aria-label="Delete conversation">
                  ✕
                </button>
              </span>
            </li>
          ))}
        </ul>
        {conversations.length === 0 && <p className="muted">No conversations yet.</p>}
        <div className="user-footer">
          {showChangePassword ? (
            <ChangePasswordScreen onDone={() => setShowChangePassword(false)} />
          ) : (
            <>
              <span className="user-name" title={auth.user.username}>
                {auth.user.username}
              </span>
              <button className="link-btn" onClick={() => setShowChangePassword(true)}>
                Change password
              </button>
              <button className="link-btn" onClick={logout}>
                Log out
              </button>
            </>
          )}
        </div>
      </aside>
      <section className="chat-pane">
        <div className="transcript" aria-live="polite" ref={transcriptRef}>
          {!activeId && <p className="muted empty-state">Where should we begin?</p>}
          {activeId &&
            messages.map((m) => (
              <p key={m.id} className={m.role === 'user' ? 'msg-user' : 'msg-assistant'}>
                {m.role === 'assistant' && m.reasoning !== undefined && (
                  <details className="reasoning">
                    <summary>Thinking</summary>
                    <p className="reasoning-body">{m.reasoning}</p>
                  </details>
                )}
                {m.content}
                {m.role === 'assistant' && m.status !== undefined && m.status !== 'complete' && (
                  <span className={`status status-${m.status}`}>{m.status}</span>
                )}
              </p>
            ))}
          {live && (
            <div className="live-block">
              {live.reasoning.length > 0 && (
                <details className={`reasoning${isTerminal(live.state) ? '' : ' shimmer'}`} open>
                  <summary>Thinking</summary>
                  <p className="reasoning-body">{live.reasoning}</p>
                </details>
              )}
              <p className="msg-assistant">
                {live.content || '\u00a0'}
                {!isTerminal(live.state) && <span className="cursor" aria-hidden="true" />}
              </p>
              {isTerminal(live.state) && (
                <p className={`status status-${live.state}`}>
                  {live.state === 'cancelled' && 'Cancelled'}
                  {live.state === 'failed' && `Failed: ${live.error ?? 'provider error'}`}
                  {live.state === 'timed_out' && 'Timed out'}
                  {live.state === 'completed' && 'Complete'}
                </p>
              )}
            </div>
          )}
        </div>
        <div className="composer">
          <select
            value={selection ? `${selection.providerId}::${selection.model}` : ''}
            onChange={(e) => {
              const value = e.target.value;
              const sep = value.indexOf('::');
              if (sep < 0) return;
              setSelection({ providerId: value.slice(0, sep), model: value.slice(sep + 2) });
            }}
            aria-label="Provider and model"
            disabled={groups.every((g) => g.models.length === 0)}
          >
            {groups.map((g) => (
              <optgroup
                key={g.providerId}
                label={`${g.name}${g.status === 'unavailable' ? ' (unavailable)' : ''}${g.stale ? ' (stale)' : ''}`}
                disabled={g.models.length === 0}
              >
                {g.models.map((m) => (
                  <option key={`${g.providerId}::${m}`} value={`${g.providerId}::${m}`}>
                    {m}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          <textarea
            value={input}
            placeholder="Send a message…"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
            rows={2}
            disabled={!activeId}
          />
          {generating ? (
            <button onClick={cancel} className="stop-btn" aria-label="Stop generation">
              Stop
            </button>
          ) : (
            <button
              onClick={send}
              disabled={!input.trim() || !selection || !activeId}
              aria-label="Send message"
            >
              Send
            </button>
          )}
        </div>
      </section>
    </main>
  );
}
