/**
 * Shared fetch wrapper: attaches the CSRF token to every state-changing
 * request and parses the canonical error contract. One place, no
 * per-component variants.
 */

let csrfToken: string | null = null;

export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

export function currentCsrfToken(): string | null {
  return csrfToken;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  get isUnauthenticated(): boolean {
    return this.status === 401 || this.code === 'UNAUTHENTICATED';
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (csrfToken && method !== 'GET' && method !== 'HEAD') {
    headers.set('X-CSRF-Token', csrfToken);
  }
  const res = await fetch(path, { ...init, headers, credentials: 'same-origin' });
  if (!res.ok) {
    let code: string | undefined;
    let message = `Request failed (${res.status})`;
    try {
      const body = (await res.json()) as { error?: { code?: string; message?: string } };
      code = body?.error?.code;
      message = body?.error?.message ?? message;
    } catch {
      // non-JSON error body
    }
    throw new ApiError(res.status, code, message);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** Fetches the session and refreshes the CSRF token. */
export async function fetchSession(): Promise<{
  authenticated: boolean;
  user?: { id: string; username: string; role: 'user' | 'admin'; status: string };
  csrfToken?: string;
}> {
  const body = await api<{
    authenticated: boolean;
    user?: { id: string; username: string; role: 'user' | 'admin'; status: string };
    csrfToken?: string;
  }>('/api/auth/session');
  setCsrfToken(body.csrfToken ?? null);
  return body;
}

/**
 * Uploads one attachment (Phase 11). Uses XHR for upload progress; the
 * multipart body limit is the file size cap, enforced server-side while
 * streaming. The CSRF token rides the same header as every other
 * state-changing request.
 */
export function uploadAttachment(
  file: File,
  onProgress?: (fraction: number) => void,
): {
  promise: Promise<{
    id: string;
    filename: string;
    mediaType: string;
    kind: 'image' | 'text';
    size: number;
    conversationId: string | null;
    messageId: string | null;
    createdAt: string;
  }>;
  abort: () => void;
} {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<{
    id: string;
    filename: string;
    mediaType: string;
    kind: 'image' | 'text';
    size: number;
    conversationId: string | null;
    messageId: string | null;
    createdAt: string;
  }>((resolve, reject) => {
    xhr.open('POST', '/api/attachments');
    if (csrfToken) xhr.setRequestHeader('X-CSRF-Token', csrfToken);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText));
        } catch {
          reject(new ApiError(xhr.status, undefined, 'Upload failed'));
        }
        return;
      }
      let code: string | undefined;
      let message = `Upload failed (${xhr.status})`;
      try {
        const body = JSON.parse(xhr.responseText) as {
          error?: { code?: string; message?: string };
        };
        code = body?.error?.code;
        message = body?.error?.message ?? message;
      } catch {
        // non-JSON error body
      }
      reject(new ApiError(xhr.status, code, message));
    };
    xhr.onerror = () => reject(new ApiError(0, undefined, 'Upload failed'));
    xhr.onabort = () => reject(new ApiError(0, 'ABORTED', 'Upload cancelled'));
    const form = new FormData();
    form.append('file', file, file.name);
    xhr.send(form);
  });
  return { promise, abort: () => xhr.abort() };
}

/** Removes a pending attachment (Phase 11; linked ones belong to their
 *  conversation and are rejected by the server). */
export async function deleteAttachment(id: string): Promise<void> {
  await api<never>(`/api/attachments/${id}`, { method: 'DELETE' });
}
