/**
 * Admin audit log (Phase 9): `_system/audit/<yyyy-mm>.jsonl`, one JSON object
 * per line, append-only. Entries carry actor, action, target, timestamp, and
 * outcome — never secrets, never passwords, never message content
 * (contracts §7). Every admin mutation writes one entry; reads do not.
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DataPaths } from '../storage/paths.js';

export interface AuditEntry {
  at: string;
  actorId: string;
  actorUsername: string;
  action: string;
  targetKind: 'user' | 'provider' | 'settings' | 'maintenance';
  targetId?: string;
  outcome: 'success' | 'failure';
  /** Free-form, non-sensitive context (counts, ids — never payloads). */
  detail?: Record<string, string | number | boolean | null>;
}

export class AuditLog {
  readonly paths: DataPaths;

  constructor(rootDir: string) {
    this.paths = new DataPaths(rootDir);
  }

  private dir(): string {
    return this.paths.systemPath('audit');
  }

  /** Appends one entry to the current month's file. Never throws. */
  async log(entry: AuditEntry): Promise<void> {
    try {
      const dir = this.dir();
      await mkdir(dir, { recursive: true });
      const month = entry.at.slice(0, 7); // yyyy-mm
      await appendFile(join(dir, `${month}.jsonl`), `${JSON.stringify(entry)}\n`, 'utf8');
    } catch {
      // The audit log must never break the mutation it describes; a failed
      // append is a survivable degradation, not a failed admin action.
    }
  }
}
