import { useEffect, useRef, useState } from 'react';
import type {
  ConversationMessageDTO,
  ConversationSummaryDTO,
  GenerationState,
} from '@shared/types.js';

interface LiveGeneration {
  id: string;
  state: GenerationState;
  content: string;
  reasoning: string;
  error?: string;
}

function isTerminal(state: GenerationState): boolean {
  return (
    state === 'completed' || state === 'cancelled' || state === 'failed' || state === 'timed_out'
  );
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(body?.error?.message ?? `Request failed (${res.status})`);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export function App() {
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState('');
  const [conversations, setConversations] = useState<ConversationSummaryDTO[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ConversationMessageDTO[]>([]);
  const [input, setInput] = useState('');
  const [live, setLive] = useState<LiveGeneration | null>(null);
  const [error, setError] = useState('');
  const esRef = useRef<EventSource | null>(null);

  const refreshConversations = () => {
    api<{ conversations: ConversationSummaryDTO[] }>('/api/conversations')
      .then((b) => setConversations(b.conversations))
      .catch(() => setError('Could not load conversations.'));
  };

  useEffect(() => {
    api<{ models: string[] }>('/api/models')
      .then((b) => {
        setModels(b.models);
        setModel((m) => m || b.models[0] || '');
      })
      .catch(() => setError('Could not load models. Is the server running?'));
    refreshConversations();
    return () => esRef.current?.close();
  }, []);

  const openConversation = (id: string) => {
    esRef.current?.close();
    esRef.current = null;
    setLive(null);
    api<{ messages: ConversationMessageDTO[] }>(`/api/conversations/${id}`)
      .then((b) => {
        setMessages(b.messages);
        setActiveId(id);
        setError('');
      })
      .catch((e: Error) => setError(e.message));
  };

  const newConversation = () => {
    api<ConversationSummaryDTO>('/api/conversations', { method: 'POST', body: '{}' })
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
    api<never>(`/api/conversations/${id}`, { method: 'PATCH', body: JSON.stringify({ title }) })
      .then(() => refreshConversations())
      .catch((e: Error) => setError(e.message));
  };

  const deleteConversation = (id: string) => {
    if (!window.confirm('Delete this conversation? This cannot be undone.')) return;
    api<never>(`/api/conversations/${id}`, { method: 'DELETE' })
      .then(() => {
        if (activeId === id) {
          setActiveId(null);
          setMessages([]);
        }
        refreshConversations();
      })
      .catch((e: Error) => setError(e.message));
  };

  const send = () => {
    const text = input.trim();
    if (!text || !model || !activeId || live) return;
    setInput('');
    setError('');
    // Optimistic user message; replaced by server state on reload.
    setMessages((ms) => [...ms, { id: `tmp-${Date.now()}`, role: 'user', content: text }]);
    setLive({ id: 'pending', state: 'pending', content: '', reasoning: '' });
    api<{ generationId: string; assistantMessageId: string }>('/api/generations', {
      method: 'POST',
      body: JSON.stringify({ conversationId: activeId, model, content: text }),
    })
      .then(({ generationId }) => {
        setLive({ id: generationId, state: 'pending', content: '', reasoning: '' });
        const es = new EventSource(`/api/generations/${generationId}/stream`);
        esRef.current = es;
        es.addEventListener('snapshot', (e) => {
          const snap = JSON.parse((e as MessageEvent).data) as {
            state: GenerationState;
            content: string;
            reasoning: string;
            error?: string;
          };
          setLive({ id: generationId, ...snap });
        });
        es.addEventListener('delta', (e) => {
          const d = JSON.parse((e as MessageEvent).data) as {
            content?: string;
            reasoning?: string;
          };
          setLive((prev) =>
            prev
              ? {
                  ...prev,
                  content: prev.content + (d.content ?? ''),
                  reasoning: prev.reasoning + (d.reasoning ?? ''),
                }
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
          setLive((prev) => (prev ? { ...prev, state: d.state, error: d.error } : null));
          refreshConversations();
          // Reload the conversation to see persisted messages.
          if (activeId) openConversation(activeId);
        });
        es.onerror = () => {
          es.close();
          esRef.current = null;
        };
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
    fetch(`/api/generations/${live.id}/cancel`, { method: 'POST' }).catch(() => {});
  };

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
      </aside>
      <section className="chat-pane">
        <div className="transcript" aria-live="polite">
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
                <details className="reasoning" open>
                  <summary>Thinking</summary>
                  <p className="reasoning-body">{live.reasoning}</p>
                </details>
              )}
              <p className="msg-assistant">{live.content || '\u00a0'}</p>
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
            value={model}
            onChange={(e) => setModel(e.target.value)}
            aria-label="Model"
            disabled={models.length === 0}
          >
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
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
              disabled={!input.trim() || !model || !activeId}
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
