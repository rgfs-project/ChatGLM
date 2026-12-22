/**
 * Admin panel (Phase 9): users, providers, settings, and maintenance inside
 * the existing shell. The panel is cosmetic convenience — authorization is
 * enforced server-side on every route (INV-24); a non-admin who somehow
 * reaches this UI gets 403s and error surfaces, not access.
 *
 * Destructive actions confirm; deleting a user requires typing the username.
 * Provider keys are write-only in the UI too (INV-25): the edit form offers
 * "replace" and "clear", never a display.
 */
import { useEffect, useMemo, useState } from 'react';
import type { JSX, ReactNode } from 'react';
import { AlertTriangle, KeyRound, RefreshCw, Trash2 } from 'lucide-react';
import { api } from './api.js';
import { Modal } from './Modal.js';
import { useResource } from './resource.js';
import { toast } from './toasts.js';

export type AdminView = 'users' | 'providers' | 'settings' | 'maintenance';

export function AdminPanel({
  view,
  onNavigate,
}: {
  view: AdminView;
  onNavigate: (v: AdminView) => void;
}): JSX.Element {
  const tabs: Array<{ id: AdminView; label: string }> = [
    { id: 'users', label: 'Users' },
    { id: 'providers', label: 'Providers' },
    { id: 'settings', label: 'Settings' },
    { id: 'maintenance', label: 'Maintenance' },
  ];
  return (
    <div className="admin-panel">
      <nav className="admin-tabs" aria-label="Admin sections">
        {tabs.map((t) => (
          <button
            key={t.id}
            className={`admin-tab${view === t.id ? ' active' : ''}`}
            aria-current={view === t.id ? 'true' : undefined}
            onClick={() => onNavigate(t.id)}
          >
            {t.label}
          </button>
        ))}
      </nav>
      <div className="admin-body">
        {view === 'users' && <UsersView />}
        {view === 'providers' && <ProvidersView />}
        {view === 'settings' && <SettingsView />}
        {view === 'maintenance' && <MaintenanceView />}
      </div>
    </div>
  );
}

/* ---------- shared bits ---------- */

/** Runs an admin mutation with toasts + a reload of the given resources. */
function useMutation(reload: Array<() => void>) {
  return async (label: string, run: () => Promise<unknown>): Promise<void> => {
    try {
      await run();
      toast(`${label} saved`, 'success');
      for (const r of reload) r();
    } catch (err) {
      toast(err instanceof Error ? err.message : `${label} failed`, 'error');
    }
  };
}

function Field({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <label className="admin-field">
      <span>{label}</span>
      {children}
    </label>
  );
}

/* ---------- users ---------- */

interface AdminUser {
  id: string;
  username: string;
  role: 'user' | 'admin';
  status: 'active' | 'disabled';
  createdAt: string;
  conversationCount: number;
}

function UsersView(): JSX.Element {
  const res = useResource<{ users: AdminUser[] }>('/api/admin/users');
  const mutate = useMutation([res.reload]);
  const [creating, setCreating] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<'user' | 'admin'>('user');
  const [deleting, setDeleting] = useState<AdminUser | null>(null);
  const [confirmName, setConfirmName] = useState('');
  const [resetting, setResetting] = useState<AdminUser | null>(null);
  const [resetPassword, setResetPassword] = useState('');

  const users = res.data?.users ?? [];

  const act = async (label: string, run: () => Promise<unknown>) => {
    await mutate(label, run);
  };

  return (
    <section aria-label="Users">
      <div className="admin-toolbar">
        <h2>Users</h2>
        <button className="btn" onClick={() => setCreating(true)}>
          New User
        </button>
      </div>
      {res.pending && users.length === 0 && <p className="admin-quiet">Loading…</p>}
      {res.error !== null && (
        <div className="region-error" role="alert">
          <p className="region-error-title">Users didn’t load</p>
          <p className="region-error-region">{res.error}</p>
          <button className="btn" onClick={() => res.reload()}>
            Try Again
          </button>
        </div>
      )}
      <table className="admin-table">
        <thead>
          <tr>
            <th>Username</th>
            <th>Role</th>
            <th>Status</th>
            <th>Chats</th>
            <th aria-label="Actions"></th>
          </tr>
        </thead>
        <tbody>
          {users.map((u) => (
            <tr key={u.id} className={u.status === 'disabled' ? 'row-disabled' : ''}>
              <td>{u.username}</td>
              <td>
                <select
                  aria-label={`Role for ${u.username}`}
                  value={u.role}
                  onChange={(e) =>
                    void act(`Role for ${u.username}`, () =>
                      api('/api/admin/users/' + u.id, {
                        method: 'PATCH',
                        body: JSON.stringify({ role: e.target.value }),
                      }),
                    )
                  }
                >
                  <option value="user">user</option>
                  <option value="admin">admin</option>
                </select>
              </td>
              <td>
                <select
                  aria-label={`Status for ${u.username}`}
                  value={u.status}
                  onChange={(e) =>
                    void act(`Status for ${u.username}`, () =>
                      api('/api/admin/users/' + u.id, {
                        method: 'PATCH',
                        body: JSON.stringify({ status: e.target.value }),
                      }),
                    )
                  }
                >
                  <option value="active">active</option>
                  <option value="disabled">disabled</option>
                </select>
              </td>
              <td>{u.conversationCount}</td>
              <td className="admin-row-actions">
                <button
                  className="icon-btn"
                  aria-label={`Set password for ${u.username}`}
                  onClick={() => {
                    setResetting(u);
                    setResetPassword('');
                  }}
                >
                  <KeyRound size={14} aria-hidden="true" />
                </button>
                <button
                  className="icon-btn danger"
                  aria-label={`Delete ${u.username}`}
                  onClick={() => {
                    setDeleting(u);
                    setConfirmName('');
                  }}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <Modal title="New user" open={creating} onClose={() => setCreating(false)}>
        <h2>New User</h2>
        <p>Registration can stay closed; accounts are created here.</p>
        <Field label="Username">
          <input value={newUsername} onChange={(e) => setNewUsername(e.target.value)} />
        </Field>
        <Field label="Initial password">
          <input
            type="password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
          />
        </Field>
        <Field label="Role">
          <select value={newRole} onChange={(e) => setNewRole(e.target.value as 'user' | 'admin')}>
            <option value="user">user</option>
            <option value="admin">admin</option>
          </select>
        </Field>
        <div className="modal-actions">
          <button className="btn" onClick={() => setCreating(false)}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={newUsername.length < 3 || newPassword.length < 8}
            onClick={() => {
              void act('User', async () => {
                await api('/api/admin/users', {
                  method: 'POST',
                  body: JSON.stringify({
                    username: newUsername.trim(),
                    password: newPassword,
                    role: newRole,
                  }),
                });
                setCreating(false);
                setNewUsername('');
                setNewPassword('');
              });
            }}
          >
            Create
          </button>
        </div>
      </Modal>

      <Modal
        title={`Set password for ${resetting?.username ?? ''}`}
        open={resetting !== null}
        onClose={() => setResetting(null)}
      >
        <h2>Set a New Password</h2>
        <p>
          {resetting?.username} will be signed out everywhere. The password is never shown again.
        </p>
        <Field label="New password">
          <input
            type="password"
            value={resetPassword}
            onChange={(e) => setResetPassword(e.target.value)}
          />
        </Field>
        <div className="modal-actions">
          <button className="btn" onClick={() => setResetting(null)}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={resetPassword.length < 8}
            onClick={() => {
              const target = resetting;
              void act('Password', async () => {
                await api(`/api/admin/users/${target!.id}/password`, {
                  method: 'POST',
                  body: JSON.stringify({ newPassword: resetPassword }),
                });
                setResetting(null);
              });
            }}
          >
            Set Password
          </button>
        </div>
      </Modal>

      <Modal
        title={`Delete ${deleting?.username ?? ''}`}
        open={deleting !== null}
        onClose={() => setDeleting(null)}
      >
        <h2>Delete This User</h2>
        <p>
          This removes their data directory — every chat. It can’t be undone. Type{' '}
          <strong>{deleting?.username}</strong> to confirm.
        </p>
        <Field label="Username">
          <input value={confirmName} onChange={(e) => setConfirmName(e.target.value)} />
        </Field>
        <div className="modal-actions">
          <button className="btn" onClick={() => setDeleting(null)}>
            Cancel
          </button>
          <button
            className="btn danger"
            disabled={deleting === null || confirmName.toLowerCase() !== deleting.username}
            onClick={() => {
              const target = deleting;
              void act('Deletion', async () => {
                await api(`/api/admin/users/${target!.id}`, {
                  method: 'DELETE',
                  body: JSON.stringify({ confirmUsername: confirmName }),
                });
                setDeleting(null);
              });
            }}
          >
            Delete Forever
          </button>
        </div>
      </Modal>
    </section>
  );
}

/* ---------- providers ---------- */

interface AdminProvider {
  id: string;
  name: string;
  kind: string;
  status: string;
  baseUrl: string;
  hasApiKey: boolean;
  stale: boolean;
  disabledReason?: string;
}

function ProvidersView(): JSX.Element {
  const res = useResource<{ providers: AdminProvider[] }>('/api/admin/providers');
  const mutate = useMutation([res.reload]);
  const [editing, setEditing] = useState<AdminProvider | null>(null);
  const [editName, setEditName] = useState('');
  const [editUrl, setEditUrl] = useState('');
  const [editKey, setEditKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addId, setAddId] = useState('');
  const [addName, setAddName] = useState('');
  const [addUrl, setAddUrl] = useState('');
  const [addKey, setAddKey] = useState('');
  const [removing, setRemoving] = useState<AdminProvider | null>(null);

  const providers = res.data?.providers ?? [];

  return (
    <section aria-label="Providers">
      <div className="admin-toolbar">
        <h2>Providers</h2>
        <button className="btn" onClick={() => setAdding(true)}>
          Add Provider
        </button>
      </div>
      {res.pending && providers.length === 0 && <p className="admin-quiet">Loading…</p>}
      {res.error !== null && (
        <div className="region-error" role="alert">
          <p className="region-error-title">Providers didn’t load</p>
          <p className="region-error-region">{res.error}</p>
          <button className="btn" onClick={() => res.reload()}>
            Try Again
          </button>
        </div>
      )}
      <ul className="admin-cards">
        {providers.map((p) => (
          <li key={p.id} className="admin-card">
            <div className="admin-card-head">
              <strong>{p.name}</strong>
              <span className={`model-status${p.status !== 'available' ? ' unavailable' : ''}`}>
                {p.stale ? 'Stale' : p.status}
              </span>
            </div>
            <div className="admin-quiet">
              {p.id} · {p.baseUrl}
              {p.hasApiKey ? ' · key set' : ''}
              {p.disabledReason ? ` · ${p.disabledReason}` : ''}
            </div>
            <div className="admin-row-actions">
              <button
                className="btn"
                onClick={() =>
                  void mutate('Connection test', () =>
                    api(`/api/admin/providers/${p.id}/test`, { method: 'POST', body: '{}' }).then(
                      (r) => {
                        const t = r as { ok: boolean; error?: string };
                        if (!t.ok) throw new Error(t.error ?? 'Connection failed');
                      },
                    ),
                  )
                }
              >
                Test
              </button>
              <button
                className="btn"
                aria-label={`Refresh models for ${p.name}`}
                onClick={() =>
                  void mutate('Refresh', () =>
                    api(`/api/admin/providers/${p.id}/refresh`, { method: 'POST', body: '{}' }),
                  )
                }
              >
                <RefreshCw size={14} aria-hidden="true" />
                Refresh
              </button>
              <button
                className="btn"
                onClick={() => {
                  setEditing(p);
                  setEditName(p.name);
                  setEditUrl(p.baseUrl);
                  setEditKey('');
                  setClearKey(false);
                }}
              >
                Edit
              </button>
              <button className="btn danger" onClick={() => setRemoving(p)}>
                Remove
              </button>
            </div>
          </li>
        ))}
      </ul>

      <Modal title="Add provider" open={adding} onClose={() => setAdding(false)}>
        <h2>Add Provider</h2>
        <p>OpenAI-compatible endpoints; the address is validated for safety on save.</p>
        <Field label="Id">
          <input value={addId} onChange={(e) => setAddId(e.target.value)} />
        </Field>
        <Field label="Name">
          <input value={addName} onChange={(e) => setAddName(e.target.value)} />
        </Field>
        <Field label="Base URL">
          <input value={addUrl} onChange={(e) => setAddUrl(e.target.value)} />
        </Field>
        <Field label="API key (optional, write-only)">
          <input type="password" value={addKey} onChange={(e) => setAddKey(e.target.value)} />
        </Field>
        <div className="modal-actions">
          <button className="btn" onClick={() => setAdding(false)}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={addId.length < 1 || addName.length < 1 || addUrl.length < 1}
            onClick={() => {
              void mutate('Provider', async () => {
                await api('/api/admin/providers', {
                  method: 'POST',
                  body: JSON.stringify({
                    id: addId.trim(),
                    name: addName.trim(),
                    kind: 'openai-compatible',
                    baseUrl: addUrl.trim(),
                    ...(addKey ? { apiKey: addKey } : {}),
                  }),
                });
                setAdding(false);
                setAddId('');
                setAddName('');
                setAddUrl('');
                setAddKey('');
              });
            }}
          >
            Add
          </button>
        </div>
      </Modal>

      <Modal
        title={`Edit ${editing?.name ?? ''}`}
        open={editing !== null}
        onClose={() => setEditing(null)}
      >
        <h2>Edit Provider</h2>
        <Field label="Name">
          <input value={editName} onChange={(e) => setEditName(e.target.value)} />
        </Field>
        <Field label="Base URL">
          <input value={editUrl} onChange={(e) => setEditUrl(e.target.value)} />
        </Field>
        <Field label="Replace API key (leave blank to keep or clear below)">
          <input type="password" value={editKey} onChange={(e) => setEditKey(e.target.value)} />
        </Field>
        <label className="admin-check">
          <input
            type="checkbox"
            checked={clearKey}
            disabled={editKey.length > 0}
            onChange={(e) => setClearKey(e.target.checked)}
          />
          <span>Clear the stored key</span>
        </label>
        <div className="modal-actions">
          <button className="btn" onClick={() => setEditing(null)}>
            Cancel
          </button>
          <button
            className="btn primary"
            onClick={() => {
              const target = editing;
              void mutate('Provider', async () => {
                await api(`/api/admin/providers/${target!.id}`, {
                  method: 'PATCH',
                  body: JSON.stringify({
                    name: editName,
                    baseUrl: editUrl,
                    ...(editKey ? { apiKey: editKey } : {}),
                    ...(clearKey && !editKey ? { clearApiKey: true } : {}),
                  }),
                });
                setEditing(null);
              });
            }}
          >
            Save
          </button>
        </div>
      </Modal>

      <Modal
        title={`Remove ${removing?.name ?? ''}`}
        open={removing !== null}
        onClose={() => setRemoving(null)}
      >
        <h2>Remove This Provider</h2>
        <p>Chats stay; new messages can’t use it. This can’t be undone.</p>
        <div className="modal-actions">
          <button className="btn" onClick={() => setRemoving(null)}>
            Cancel
          </button>
          <button
            className="btn danger"
            onClick={() => {
              const target = removing;
              void mutate('Removal', async () => {
                await api(`/api/admin/providers/${target!.id}`, { method: 'DELETE' });
                setRemoving(null);
              });
            }}
          >
            Remove
          </button>
        </div>
      </Modal>
    </section>
  );
}

/* ---------- settings ---------- */

interface AdminSettings {
  registrationMode?: 'open' | 'closed';
  defaultModel?: { providerId: string; modelId: string } | null;
  hiddenModels?: Array<{ providerId: string; modelId: string }>;
  effectiveRegistrationMode?: 'open' | 'closed';
  /** Phase 11: attachment limit overrides (absent → env defaults). */
  attachmentLimits?: {
    maxFileSize: number;
    maxPerMessage: number;
    userQuotaBytes: number;
    inlineTextBytes: number;
    pendingTtlMs: number;
  };
  effectiveAttachmentLimits?: {
    maxFileSize: number;
    maxPerMessage: number;
    userQuotaBytes: number;
    inlineTextBytes: number;
    pendingTtlMs: number;
  };
}

function SettingsView(): JSX.Element {
  const res = useResource<AdminSettings>('/api/admin/settings');
  const mutate = useMutation([res.reload]);
  const modelsRes = useResource<{ groups: Array<{ providerId: string; models: string[] }> }>(
    '/api/models',
  );
  const data = res.data;
  const effective = data?.effectiveRegistrationMode ?? data?.registrationMode;

  const [hideProvider, setHideProvider] = useState('');
  const [hideModel, setHideModel] = useState('');
  const pairs = useMemo(() => {
    const out: Array<{ providerId: string; modelId: string }> = [];
    for (const g of modelsRes.data?.groups ?? []) {
      for (const m of g.models) out.push({ providerId: g.providerId, modelId: m });
    }
    return out;
  }, [modelsRes.data]);
  const hidden = useMemo(
    () => new Set((data?.hiddenModels ?? []).map((p) => `${p.providerId}/${p.modelId}`)),
    [data],
  );
  const [defaultProvider, setDefaultProvider] = useState('');
  const [defaultModel, setDefaultModel] = useState('');
  // Phase 11: attachment limit inputs, prefilled from the effective values.
  const [limitForm, setLimitForm] = useState({
    maxFileSize: '',
    maxPerMessage: '',
    userQuotaBytes: '',
    inlineTextBytes: '',
  });
  const limitsPair = data?.attachmentLimits ?? data?.effectiveAttachmentLimits;
  useEffect(() => {
    if (limitsPair) {
      setLimitForm({
        maxFileSize: String(Math.round(limitsPair.maxFileSize / (1024 * 1024))),
        maxPerMessage: String(limitsPair.maxPerMessage),
        userQuotaBytes: String(Math.round(limitsPair.userQuotaBytes / (1024 * 1024))),
        inlineTextBytes: String(Math.round(limitsPair.inlineTextBytes / 1024)),
      });
    }
  }, [limitsPair]);

  const defaultPair = data?.defaultModel;
  useEffect(() => {
    if (defaultPair) {
      setDefaultProvider(defaultPair.providerId);
      setDefaultModel(defaultPair.modelId);
    }
  }, [defaultPair]);

  return (
    <section aria-label="Settings">
      <div className="admin-toolbar">
        <h2>Settings</h2>
      </div>
      {res.pending && data === undefined && <p className="admin-quiet">Loading…</p>}
      {data !== undefined && (
        <>
          <div className="admin-setting">
            <h3>Registration</h3>
            <p className="admin-quiet">
              New accounts can register themselves{' '}
              {effective === 'open' ? 'right now' : 'never — create accounts in Users'}.
            </p>
            <select
              aria-label="Registration mode"
              value={data.registrationMode ?? ''}
              onChange={(e) =>
                void mutate('Registration mode', () =>
                  api('/api/admin/settings', {
                    method: 'PATCH',
                    body: JSON.stringify({
                      registrationMode: e.target.value === '' ? undefined : e.target.value,
                    }),
                  }),
                )
              }
            >
              <option value="">Follow the server default</option>
              <option value="open">Open</option>
              <option value="closed">Closed</option>
            </select>
          </div>

          <div className="admin-setting">
            <h3>Model Visibility</h3>
            <p className="admin-quiet">
              Hidden pairs disappear from users’ model lists and are rejected at send time. Admins
              always see everything.
            </p>
            <ul className="admin-chips">
              {pairs.map((p) => {
                const key = `${p.providerId}/${p.modelId}`;
                const isHidden = hidden.has(key);
                return (
                  <li key={key}>
                    <label className="admin-check">
                      <input
                        type="checkbox"
                        checked={isHidden}
                        onChange={() => {
                          const next = pairs.filter((q) =>
                            isHidden ? hidden.has(`${q.providerId}/${q.modelId}`) && q !== p : true,
                          );
                          void mutate('Model visibility', () =>
                            api('/api/admin/settings', {
                              method: 'PATCH',
                              body: JSON.stringify({
                                hiddenModels: isHidden
                                  ? (data?.hiddenModels ?? []).filter(
                                      (q) => `${q.providerId}/${q.modelId}` !== key,
                                    )
                                  : [...(data?.hiddenModels ?? []), p],
                              }),
                            }),
                          );
                          void next;
                        }}
                      />
                      <span>{key}</span>
                    </label>
                  </li>
                );
              })}
            </ul>
            {pairs.length === 0 && <p className="admin-quiet">No models discovered yet.</p>}
            <div className="admin-inline-form">
              <Field label="providerId">
                <input value={hideProvider} onChange={(e) => setHideProvider(e.target.value)} />
              </Field>
              <Field label="modelId">
                <input value={hideModel} onChange={(e) => setHideModel(e.target.value)} />
              </Field>
              <button
                className="btn"
                disabled={hideProvider.length < 1 || hideModel.length < 1}
                onClick={() => {
                  const pair = { providerId: hideProvider.trim(), modelId: hideModel.trim() };
                  void mutate('Model visibility', async () => {
                    await api('/api/admin/settings', {
                      method: 'PATCH',
                      body: JSON.stringify({
                        hiddenModels: [...(data?.hiddenModels ?? []), pair],
                      }),
                    });
                    setHideProvider('');
                    setHideModel('');
                  });
                }}
              >
                Hide Pair
              </button>
            </div>
          </div>

          <div className="admin-setting">
            <h3>Default Model</h3>
            <p className="admin-quiet">Suggested for new conversations.</p>
            <div className="admin-inline-form">
              <Field label="providerId">
                <input
                  value={defaultProvider}
                  onChange={(e) => setDefaultProvider(e.target.value)}
                />
              </Field>
              <Field label="modelId">
                <input value={defaultModel} onChange={(e) => setDefaultModel(e.target.value)} />
              </Field>
              <button
                className="btn"
                onClick={() =>
                  void mutate('Default model', () =>
                    api('/api/admin/settings', {
                      method: 'PATCH',
                      body: JSON.stringify({
                        defaultModel:
                          defaultProvider && defaultModel
                            ? { providerId: defaultProvider, modelId: defaultModel }
                            : null,
                      }),
                    }),
                  )
                }
              >
                Save
              </button>
            </div>
          </div>

          <div className="admin-setting">
            <h3>Attachment Limits</h3>
            <p className="admin-quiet">
              Upload caps for every user. Blank fields follow the server defaults
              {data.effectiveAttachmentLimits !== undefined && (
                <>
                  {' '}
                  (currently {formatLimitBytes(data.effectiveAttachmentLimits.maxFileSize)} per
                  file, {data.effectiveAttachmentLimits.maxPerMessage} per message,{' '}
                  {formatLimitBytes(data.effectiveAttachmentLimits.userQuotaBytes)} per user)
                </>
              )}
              .
            </p>
            <div className="admin-inline-form">
              <Field label="max file (MB)">
                <input
                  type="number"
                  min={1}
                  value={limitForm.maxFileSize}
                  onChange={(e) => setLimitForm({ ...limitForm, maxFileSize: e.target.value })}
                />
              </Field>
              <Field label="per message (1-10)">
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={limitForm.maxPerMessage}
                  onChange={(e) => setLimitForm({ ...limitForm, maxPerMessage: e.target.value })}
                />
              </Field>
              <Field label="user quota (MB)">
                <input
                  type="number"
                  min={1}
                  value={limitForm.userQuotaBytes}
                  onChange={(e) => setLimitForm({ ...limitForm, userQuotaBytes: e.target.value })}
                />
              </Field>
              <Field label="inline text (KB)">
                <input
                  type="number"
                  min={1}
                  value={limitForm.inlineTextBytes}
                  onChange={(e) => setLimitForm({ ...limitForm, inlineTextBytes: e.target.value })}
                />
              </Field>
              <button
                className="btn"
                onClick={() => {
                  const parse = (v: string): number | undefined => {
                    const n = Number(v);
                    return Number.isFinite(n) && n > 0 ? n : undefined;
                  };
                  const next: Record<string, number> = {};
                  const mb = (v: string): number | undefined => {
                    const parsed = parse(v);
                    return parsed === undefined ? undefined : Math.round(parsed * 1024 * 1024);
                  };
                  const kb = (v: string): number | undefined => {
                    const parsed = parse(v);
                    return parsed === undefined ? undefined : Math.round(parsed * 1024);
                  };
                  const f = mb(limitForm.maxFileSize);
                  const p = parse(limitForm.maxPerMessage);
                  const q = mb(limitForm.userQuotaBytes);
                  const i = kb(limitForm.inlineTextBytes);
                  if (f !== undefined) next.maxFileSize = f;
                  if (p !== undefined) next.maxPerMessage = p;
                  if (q !== undefined) next.userQuotaBytes = q;
                  if (i !== undefined) next.inlineTextBytes = i;
                  void mutate('Attachment limits', () =>
                    api('/api/admin/settings', {
                      method: 'PATCH',
                      body: JSON.stringify({
                        attachmentLimits: {
                          ...(data.attachmentLimits ?? data.effectiveAttachmentLimits ?? {}),
                          ...next,
                        },
                      }),
                    }),
                  );
                }}
              >
                Save limits
              </button>
            </div>
            {data.attachmentLimits !== undefined && (
              <p className="admin-quiet">
                Overrides are in effect.{' '}
                <button
                  className="btn"
                  onClick={() =>
                    void mutate('Attachment limits', () =>
                      api('/api/admin/settings', {
                        method: 'PATCH',
                        body: JSON.stringify({ attachmentLimits: undefined }),
                      }),
                    )
                  }
                >
                  Reset to Server Defaults
                </button>
              </p>
            )}
          </div>
        </>
      )}
    </section>
  );
}

/** MB/KB display helper for the settings view. */
function formatLimitBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(0)} MB`;
  return `${(n / 1024).toFixed(0)} KB`;
}

/* ---------- maintenance ---------- */

function MaintenanceView(): JSX.Element {
  const [result, setResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const rebuild = async (userId?: string) => {
    setBusy(true);
    try {
      const r = (await api('/api/admin/maintenance/rebuild-index', {
        method: 'POST',
        body: JSON.stringify(userId ? { userId } : {}),
      })) as { users: number; conversations: number };
      setResult(
        `Rebuilt ${r.conversations} conversations for ${r.users} user${r.users === 1 ? '' : 's'}.`,
      );
      toast('Index rebuilt', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Rebuild failed', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Maintenance">
      <div className="admin-toolbar">
        <h2>Maintenance</h2>
      </div>
      <div className="admin-setting">
        <h3>Conversation Index</h3>
        <p className="admin-quiet">
          The index is derived from the canonical Markdown; rebuild it if it ever disagrees. Nothing
          is lost either way.
        </p>
        <div className="admin-row-actions">
          <button className="btn" disabled={busy} onClick={() => void rebuild()}>
            <RefreshCw size={14} aria-hidden="true" />
            Rebuild for All Users
          </button>
        </div>
        {result !== null && (
          <p className="admin-quiet" role="status">
            <AlertTriangle size={14} aria-hidden="true" /> {result}
          </p>
        )}
      </div>
    </section>
  );
}
