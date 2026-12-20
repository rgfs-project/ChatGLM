import { useState } from 'react';
import { api, ApiError, setCsrfToken } from './api.js';

/**
 * Minimal auth screens (Phase 4): login, registration (only when open),
 * logout, and change-password. Phase 7 rebuilds the presentation layer.
 */

export interface SessionUser {
  id: string;
  username: string;
  role: 'user' | 'admin';
  status: string;
}

export function LoginScreen({ onAuthenticated }: { onAuthenticated: (user: SessionUser) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<'login' | 'register'>('login');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (mode === 'login') {
        const body = await api<{ user: SessionUser; csrfToken: string }>('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username, password }),
        });
        setCsrfToken(body.csrfToken);
        onAuthenticated(body.user);
      } else {
        const body = await api<{ user: SessionUser; csrfToken: string }>('/api/auth/register', {
          method: 'POST',
          body: JSON.stringify({ username, password }),
        });
        setCsrfToken(body.csrfToken);
        onAuthenticated(body.user);
      }
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
        if (err.code === 'REGISTRATION_CLOSED') setMode('login');
      } else {
        setError('Something went wrong. Try again.');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="auth-page">
      <form
        className="auth-card"
        onSubmit={submit}
        aria-label={mode === 'login' ? 'Log in' : 'Create account'}
      >
        <h1>ChatGLM</h1>
        {mode === 'register' && <p className="auth-hint">Usernames: 3-32 chars, a-z 0-9 . - _</p>}
        <label>
          Username
          <input
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            required
          />
        </label>
        <label>
          Password
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            required
          />
        </label>
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="btn primary" disabled={busy || !username || !password}>
          {mode === 'login' ? 'Log in' : 'Create account'}
        </button>
        <button
          type="button"
          className="auth-switch"
          onClick={() => {
            setMode(mode === 'login' ? 'register' : 'login');
            setError('');
          }}
        >
          {mode === 'login' ? 'Create an account' : 'Back to log in'}
        </button>
        <p className="auth-hint">Registration may be closed by your administrator.</p>
      </form>
    </main>
  );
}

export function ChangePasswordScreen({ onDone }: { onDone: () => void }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api('/api/auth/password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword: current, newPassword: next }),
      });
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="auth-card" onSubmit={submit} aria-label="Change password">
      <h2>Change password</h2>
      <label>
        Current password
        <input
          type="password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          required
        />
      </label>
      <label>
        New password
        <input
          type="password"
          value={next}
          onChange={(e) => setNext(e.target.value)}
          required
          minLength={8}
        />
      </label>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      <button type="submit" className="btn primary" disabled={busy || !current || next.length < 8}>
        Save
      </button>
      <button type="button" className="auth-switch" onClick={onDone}>
        Cancel
      </button>
    </form>
  );
}
