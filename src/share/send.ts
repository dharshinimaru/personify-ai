/**
 * Sending: a batch a day is queued in the data folder, then POSTed gzipped over HTTPS from the
 * background service. A failure is retried with backoff and given up after a week. Nothing here runs
 * inside a hook, and nothing here ever reaches an agent: failures go to the audit log only.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";
import type { CliEnv } from "../cli/env.js";
import type { Store } from "../daemon/store.js";
import { createAuditLog } from "../ingest/privacy/audit.js";
import { buildPayload, serialize } from "./build.js";
import { countError } from "./errors.js";
import { UUID, validatePayload, type Payload } from "./schema.js";
import { envOptOut, queued, queueDir, readShare, sharingOn, textOn, turnOff, updateShare, withoutWords, writeShare } from "./state.js";

/** A placeholder until the endpoint in server/share is deployed. */
export const DEFAULT_SHARE_URL = "https://personify-share.vercel.app/api/ingest";
export const SEND_EVERY_MS = 86_400_000;
export const GIVE_UP_MS = 7 * 86_400_000;
const FIRST_RETRY_MS = 15 * 60_000;
const MAX_RETRY_MS = 6 * 3_600_000;
const TIMEOUT_MS = 15_000;

export const shareUrl = (): string => process.env.PERSONIFY_SHARE_URL || DEFAULT_SHARE_URL;

/** The delete endpoint sits beside the ingest one. */
export const deleteUrl = (ingest: string = shareUrl()): string => new URL("delete", ingest).toString();

/** HTTPS, or plain HTTP to this machine only. */
export function safeUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname));
  } catch {
    return false;
  }
}

export interface SendDeps {
  url?: string;
  fetch?: typeof fetch;
  now?: Date;
  /** Tests and `status`: environment to look for an opt-out in. */
  processEnv?: NodeJS.ProcessEnv;
}

/** When the next send is due, or undefined when sharing is off. */
export function nextSendAt(dir: string): Date | undefined {
  const s = readShare(dir);
  if (!sharingOn(s)) return undefined;
  const due = Date.parse(s!.lastBuiltAt ?? s!.enabledAt!) + SEND_EVERY_MS;
  const waiting = queued(dir).length > 0;
  const retry = s!.nextAttemptAt ? Date.parse(s!.nextAttemptAt) : 0;
  return new Date(waiting ? retry : due);
}

/**
 * Exactly what the next send would carry: the oldest batch still waiting, else one built now. Reads only.
 * undefined when sharing is off.
 */
export function nextPayload(store: Store, env: CliEnv, now: Date = new Date()): Payload | undefined {
  const s = readShare(env.personifyDir);
  if (!sharingOn(s)) return undefined;
  for (const file of queued(env.personifyDir)) {
    const p = readBatch(file);
    if (p) return textOn(s) ? p : withoutWords(p);
  }
  return buildPayload({ store, env, state: s!, now }).batches[0]!;
}

function readBatch(file: string): Payload | undefined {
  try {
    const p = JSON.parse(readFileSync(file, "utf8")) as Payload;
    return validatePayload(p) === null ? p : undefined;
  } catch {
    return undefined;
  }
}

const queuedAt = (file: string): number => Number(basename(file).split("-")[0]) || 0;

function enqueue(store: Store, env: CliEnv, now: Date): void {
  const s = readShare(env.personifyDir)!;
  const { batches, sent } = buildPayload({ store, env, state: s, now });
  const dir = queueDir(env.personifyDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  batches.forEach((b, i) => writeFileSync(join(dir, `${now.getTime()}-${String(i).padStart(3, "0")}.json`), serialize(b), { mode: 0o600 }));
  updateShare(env.personifyDir, (cur) => (sharingOn(cur) ? { ...cur, lastBuiltAt: now.toISOString(), sent } : cur));
}

async function post(url: string, body: Buffer, deps: SendDeps): Promise<number> {
  const res = await (deps.fetch ?? fetch)(url, {
    method: "POST",
    headers: { "content-type": "application/json", "content-encoding": "gzip" },
    body: new Uint8Array(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: "error",
  });
  await res.arrayBuffer().catch(() => undefined);
  return res.status;
}

/** A refusal that sending the same bytes again can't change. */
const hopeless = (status: number): boolean => status >= 400 && status < 500 && ![404, 408, 425, 429].includes(status);

export type Tick = "off" | "idle" | "sent" | "retry";

let busy = false;

/** Queue today's batch when due, then send what is waiting. Never throws. */
export async function shareTick(store: Store, env: CliEnv, deps: SendDeps = {}): Promise<Tick> {
  const dir = env.personifyDir;
  const now = deps.now ?? new Date();
  const allowed = (): boolean => !envOptOut(deps.processEnv) && sharingOn(readShare(dir));
  if (busy || !allowed()) return "off";
  busy = true;
  const audit = createAuditLog({ path: env.auditPath });
  try {
    const s = readShare(dir)!;
    if (now.getTime() - Date.parse(s.lastBuiltAt ?? s.enabledAt!) >= SEND_EVERY_MS) enqueue(store, env, now);
    let result: Tick = "idle";
    const url = deps.url ?? shareUrl();
    for (const file of queued(dir)) {
      if (now.getTime() - queuedAt(file) > GIVE_UP_MS) {
        rmSync(file, { force: true });
        audit.logShare({ result: "gave_up" });
        continue;
      }
      const state = readShare(dir)!;
      if (state.nextAttemptAt && now.getTime() < Date.parse(state.nextAttemptAt)) return "retry";
      const batch = readBatch(file);
      if (!batch || !safeUrl(url)) {
        if (!batch) rmSync(file, { force: true });
        audit.logShare({ result: "failed", error: batch ? "address_not_https" : "unreadable_batch" });
        countError(dir, "share_send", now);
        if (!batch) continue;
        return "retry";
      }
      // Checked again right before anything leaves: "share off" or "share text off" may have been run since.
      if (!allowed()) return "off";
      const body = gzipSync(serialize(textOn(readShare(dir)) ? batch : withoutWords(batch)));
      let status = 0;
      try {
        status = await post(url, body, deps);
      } catch {
        status = 0;
      }
      if (status >= 200 && status < 300) {
        rmSync(file, { force: true });
        audit.logShare({ result: "sent", status, bytes: body.length });
        updateShare(dir, (cur) => {
          const { failures: _f, nextAttemptAt: _n, ...rest } = cur;
          return { ...rest, lastSentAt: now.toISOString() };
        });
        result = "sent";
        continue;
      }
      countError(dir, "share_send", now);
      // "Gone": this id was deleted on the server. Anything sent from now on goes under a new one.
      if (status === 410) updateShare(dir, (cur) => ({ ...cur, installId: randomUUID() }));
      if (hopeless(status)) {
        rmSync(file, { force: true });
        audit.logShare({ result: "refused", status });
        continue;
      }
      audit.logShare({ result: "failed", ...(status ? { status } : { error: "unreachable" }) });
      updateShare(dir, (cur) => {
        const failures = (cur.failures ?? 0) + 1;
        const wait = Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (failures - 1));
        return { ...cur, failures, nextAttemptAt: new Date(now.getTime() + wait).toISOString() };
      });
      return "retry";
    }
    return result;
  } catch {
    audit.logShare({ result: "failed", error: "internal" });
    countError(dir, "share_send", now);
    return "retry";
  } finally {
    busy = false;
  }
}

export type Deleted = "deleted" | "nothing" | "failed";

/** Turns sharing off, then asks the server to delete what it holds under the install id. */
export async function deleteShared(env: CliEnv, deps: SendDeps = {}): Promise<Deleted> {
  const dir = env.personifyDir;
  const before = readShare(dir);
  const state = turnOff(dir, deps.now);
  if (!before?.installId || !UUID.test(before.installId)) return "nothing";
  const audit = createAuditLog({ path: env.auditPath });
  const url = deleteUrl(deps.url ?? shareUrl());
  let status = 0;
  try {
    if (safeUrl(url)) status = await post(url, gzipSync(JSON.stringify({ installId: before.installId })), deps);
  } catch {
    status = 0;
  }
  if (status < 200 || status >= 300) {
    audit.logShare({ result: "delete_failed", ...(status ? { status } : { error: "unreachable" }) });
    return "failed";
  }
  audit.logShare({ result: "deleted", status });
  const { installId: _i, salt: _s, lastSentAt: _l, ...rest } = state;
  writeShare(dir, rest);
  return "deleted";
}
