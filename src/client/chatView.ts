/** Pure helpers for the chat view (`.Phases/instructions.md`). */

/** Room needed below the last turn so its user message can sit at the top. */
export function spacerHeight(viewHeight: number, turnHeight: number): number {
  return Math.max(0, Math.floor(viewHeight - turnHeight));
}

/** The reasoning summary once the answer has started. */
export function thoughtLabel(seconds: number | undefined): string {
  return seconds === undefined ? 'Thought' : `Thought for ${Math.max(1, Math.round(seconds))}s`;
}

export type DayGroup = 'Today' | 'Yesterday' | 'Earlier';

export function dayGroup(iso: string, now: Date = new Date()): DayGroup {
  const then = new Date(iso);
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (then.getTime() >= start) return 'Today';
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  return then.getTime() >= yesterday ? 'Yesterday' : 'Earlier';
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
