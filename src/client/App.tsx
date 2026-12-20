import { useEffect, useRef, useState } from 'react';
import type { GenerationSnapshotDTO, GenerationState, ProviderChatMessage } from '@shared/types.js';

interface Message {
  role: 'user' | 'assistant';
  content: string;
}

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

export function App() {
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState('');
  const [input, setInput] = useState('');
  const [messages, setMessages] = useState<Message[]>([]);
  const [live, setLive] = useState<LiveGeneration | null>(null);
  const [status, setStatus] = useState<'idle' | 'error' | 'generating'>('idle');
  const [errorText, setErrorText] = useState('');
  const esRef = useRef<EventSource | null>(null);

  useEffect(() => {
    fetch('/api/models')
      .then(async (res) => {
        if (!res.ok) throw new Error('models failed');
        const body = (await res.json()) as { models: string[] };
        setModels(body.models);
        setModel((m) => m || body.models[0] || '');
      })
      .catch(() => setErrorText('Could not load models. Is the server running?'));
    return () => esRef.current?.close();
  }, []);

  const send = () => {
    const text = input.trim();
    if (!text || !model || live) return;
    const nextMessages: Message[] = [...messages, { role: 'user', content: text }];
    setMessages(nextMessages);
    setInput('');
    setStatus('generating');
    setErrorText('');

    const providerMessages: ProviderChatMessage[] = nextMessages.map((m) => ({
      role: m.role,
      content: m.content,
    }));

    fetch('/api/generations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: providerMessages }),
    })
      .then(async (res) => {
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as {
            error?: { message?: string };
          } | null;
          throw new Error(body?.error?.message ?? 'Generation could not be started');
        }
        return (await res.json()) as { generationId: string };
      })
      .then(({ generationId }) => {
        setLive({ id: generationId, state: 'pending', content: '', reasoning: '' });
        const es = new EventSource(`/api/generations/${generationId}/stream`);
        esRef.current = es;
        es.addEventListener('snapshot', (e) => {
          const snap = JSON.parse((e as MessageEvent).data) as GenerationSnapshotDTO;
          setLive({
            id: generationId,
            state: snap.state,
            content: snap.content,
            reasoning: snap.reasoning,
            error: snap.error,
          });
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
          setLive((prev) => {
            const finished = prev ?? {
              id: generationId,
              state: d.state,
              content: '',
              reasoning: '',
            };
            const final = { ...finished, state: d.state, error: d.error };
            if (d.state === 'completed') {
              setMessages((ms) => [...ms, { role: 'assistant' as const, content: final.content }]);
              setStatus('idle');
              return null;
            }
            setStatus('idle');
            return final;
          });
        });
        es.onerror = () => {
          // The server closes the stream on done; anything else keeps state as-is.
          es.close();
          esRef.current = null;
        };
      })
      .catch((err: Error) => {
        setMessages(nextMessages.slice(0, -1)); // roll back the optimistic user message
        setStatus('error');
        setErrorText(err.message);
      });
  };

  const cancel = () => {
    if (!live) return;
    fetch(`/api/generations/${live.id}/cancel`, { method: 'POST' }).catch(() => {});
  };

  const generating = live !== null && !isTerminal(live.state);

  return (
    <main className="chat-page">
      <h1>ChatGLM</h1>
      {errorText && (
        <p className="error-text" role="alert">
          {errorText}
        </p>
      )}
      {models.length === 0 && !errorText && <p className="muted">No models configured.</p>}
      <div className="transcript" aria-live="polite">
        {messages.map((m, i) => (
          <p key={i} className={m.role === 'user' ? 'msg-user' : 'msg-assistant'}>
            {m.content}
          </p>
        ))}
        {live && (
          <div className="live-block">
            {live.reasoning.length > 0 && (
              <details className="reasoning">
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
        />
        {generating ? (
          <button onClick={cancel} className="stop-btn" aria-label="Stop generation">
            Stop
          </button>
        ) : (
          <button onClick={send} disabled={!input.trim() || !model} aria-label="Send message">
            Send
          </button>
        )}
      </div>
      {generating && <p className="muted generating-hint">Generation in progress…</p>}
      {status === 'error' && <p className="muted">Something went wrong. Try again.</p>}
    </main>
  );
}
