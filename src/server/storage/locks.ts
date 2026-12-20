/**
 * In-process keyed locks (contracts §2): one lock per conversation, one per
 * attachment, one for the user registry, and a queue per derived index.
 * Every canonical mutation, including deletion, holds the relevant lock.
 * Single process only.
 */
const chains = new Map<string, Promise<unknown>>();

export function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve();
  const run = prev.then(() => fn());
  const swallowed = run.catch(() => {
    // The chain never wedges on one failure; the caller still sees its own
    // rejection through `run`.
  });
  chains.set(key, swallowed);
  void swallowed.then(() => {
    if (chains.get(key) === swallowed) chains.delete(key);
  });
  return run;
}

/** Number of live lock chains (diagnostics/tests). */
export function lockCount(): number {
  return chains.size;
}

export function conversationLockKey(userId: string, conversationId: string): string {
  return `convo:${userId}/${conversationId}`;
}

export function attachmentLockKey(userId: string, attachmentId: string): string {
  return `att:${userId}/${attachmentId}`;
}

export function registryLockKey(): string {
  return 'registry';
}

export function indexQueueKey(userId: string): string {
  return `index:${userId}`;
}
