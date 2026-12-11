/**
 * Append-only audit log of every file read and model call made by personify.
 * JSON Lines at ~/.personify/audit.log. Nothing in this module deletes,
 * truncates, or edits existing entries.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ForbiddenPathError, isForbiddenPath } from './forbidden.js';
import { redact, redactText } from './redact.js';

export interface FileReadEntry {
  ts: string;
  kind: 'file_read';
  path: string;
  purpose: string;
}

export interface ModelCallEntry {
  ts: string;
  kind: 'model_call';
  model: string;
  purpose: string;
  /** Byte length of the redacted payload. The payload text itself is never stored. */
  bytes: number;
  /** sha256 (hex) of the redacted payload. */
  sha256: string;
  /** Redaction counts by type, from redact(). */
  redactions: Record<string, number>;
}

export interface BlockedReadEntry {
  ts: string;
  kind: 'blocked_read';
  path: string;
  reason?: string;
}

/** A send to the sharing endpoint, or a delete request. Never the payload or the address. */
export interface ShareEntry {
  ts: string;
  kind: 'share';
  result: 'sent' | 'failed' | 'refused' | 'gave_up' | 'deleted' | 'delete_failed';
  status?: number;
  /** Compressed size sent. */
  bytes?: number;
  error?: 'unreachable' | 'address_not_https' | 'unreadable_batch' | 'internal';
}

export type AuditEntry = FileReadEntry | ModelCallEntry | BlockedReadEntry | ShareEntry;

export interface AuditLog {
  /** Throws ForbiddenPathError (after logging a blocked_read) for forbidden paths. */
  logFileRead(path: string, purpose: string): void;
  logModelCall(info: { model: string; purpose: string; payload: string }): void;
  logShare(info: Omit<ShareEntry, 'ts' | 'kind'>): void;
  read(): AuditEntry[];
  /** Most recent I/O error swallowed by this log, if any. */
  readonly lastError: Error | undefined;
}

export function defaultAuditPath(): string {
  return path.join(os.homedir(), '.personify', 'audit.log');
}

export function createAuditLog(opts?: { path?: string; now?: () => Date }): AuditLog {
  const file = opts?.path ?? defaultAuditPath();
  const now = opts?.now ?? (() => new Date());
  let lastError: Error | undefined;

  const fail = (e: unknown): void => {
    lastError = e instanceof Error ? e : new Error(String(e));
  };

  const append = (entry: AuditEntry): void => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      let existed = false;
      try {
        if (fs.lstatSync(file).isSymbolicLink()) {
          throw new Error('audit log path is a symlink; refusing to write');
        }
        existed = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
      fs.appendFileSync(file, JSON.stringify(entry) + '\n', { flag: 'a', mode: 0o600 });
      if (existed && process.platform !== 'win32' && (fs.statSync(file).mode & 0o077) !== 0) {
        fs.chmodSync(file, 0o600);
      }
    } catch (e) {
      fail(e);
    }
  };

  const scrub = (v: string): string => {
    try {
      return redactText(v);
    } catch (e) {
      fail(e);
      return '[REDACTION_FAILED]';
    }
  };

  return {
    get lastError() {
      return lastError;
    },

    logFileRead(p, purpose) {
      const check = isForbiddenPath(p);
      if (check.forbidden) {
        // Path only; never any content.
        append({ ts: now().toISOString(), kind: 'blocked_read', path: scrub(p), reason: check.reason });
        throw new ForbiddenPathError(p, check.reason ?? 'forbidden');
      }
      append({ ts: now().toISOString(), kind: 'file_read', path: scrub(p), purpose: scrub(purpose) });
    },

    logModelCall({ model, purpose, payload }) {
      let redacted = '';
      let redactions: Record<string, number> = {};
      try {
        const r = redact(payload);
        redacted = r.text;
        redactions = r.counts;
      } catch (e) {
        // Never store anything derived from an unredacted payload.
        fail(e);
      }
      append({
        ts: now().toISOString(),
        kind: 'model_call',
        model: scrub(model),
        purpose: scrub(purpose),
        bytes: Buffer.byteLength(redacted, 'utf8'),
        sha256: createHash('sha256').update(redacted, 'utf8').digest('hex'),
        redactions,
      });
    },

    logShare(info) {
      append({ ts: now().toISOString(), kind: 'share', ...info });
    },

    read() {
      let raw: string;
      try {
        raw = fs.readFileSync(file, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') fail(e);
        return [];
      }
      const out: AuditEntry[] = [];
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const v = JSON.parse(line) as AuditEntry;
          if (v && typeof v === 'object' && typeof v.kind === 'string') out.push(v);
        } catch {
          // corrupt line: skip
        }
      }
      return out;
    },
  };
}
