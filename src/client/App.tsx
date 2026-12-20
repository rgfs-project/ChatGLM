import { useEffect, useState } from 'react';
import type { HealthDTO } from '@shared/types';

type HealthState = { kind: 'loading' } | { kind: 'error' } | { kind: 'ok'; health: HealthDTO };

export function App() {
  const [state, setState] = useState<HealthState>({ kind: 'loading' });

  useEffect(() => {
    let cancelled = false;
    fetch('/api/health')
      .then(async (res) => {
        if (!res.ok) throw new Error('health check failed');
        const body = (await res.json()) as HealthDTO;
        if (!cancelled) setState({ kind: 'ok', health: body });
      })
      .catch(() => {
        if (!cancelled) setState({ kind: 'error' });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main className="health-page">
      <h1>ChatGLM</h1>
      {state.kind === 'loading' && <p className="health-status">Checking server…</p>}
      {state.kind === 'error' && (
        <p className="health-status health-error" role="alert">
          Server unreachable. Start the server and reload.
        </p>
      )}
      {state.kind === 'ok' && (
        <p className="health-status health-ok">Server ok · version {state.health.version}</p>
      )}
    </main>
  );
}
