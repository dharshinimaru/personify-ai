/**
 * Whether you said yes to sharing, kept in `<data folder>/share.json`. Sending needs a recorded yes to
 * the current wording; anything else (no file, a broken file, an older yes) sends nothing.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONSENT_VERSION, TEXT_CONSENT_VERSION, validatePayload, type Payload } from "./schema.js";

export const SHARE_FILE = "share.json";
export const QUEUE_DIR = "share-queue";

export interface ShareState {
  consent: "on" | "off";
  consentVersion: number;
  answeredAt: string;
  /** Only what happens after this is ever sent. */
  enabledAt?: string;
  /** Random; not derived from anything on this machine. */
  installId?: string;
  /** Hashes repo names. Never sent. */
  salt?: string;
  lastBuiltAt?: string;
  lastSentAt?: string;
  nextAttemptAt?: string;
  failures?: number;
  /** The second question: may their own explanations go too? Absent = not answered. */
  text?: "on" | "off";
  textVersion?: number;
  textAnsweredAt?: string;
  /** Only words said after this are ever sent. */
  textEnabledAt?: string;
  /** Examples already queued: id → what they said, so one is sent again only if it changed. */
  sent?: Record<string, string>;
}

export function readShare(dir: string): ShareState | undefined {
  try {
    const s = JSON.parse(readFileSync(join(dir, SHARE_FILE), "utf8")) as ShareState;
    return s && (s.consent === "on" || s.consent === "off") ? s : undefined;
  } catch {
    return undefined;
  }
}

export function writeShare(dir: string, s: ShareState): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, SHARE_FILE);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(s)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/** Reads again before writing, so a long send can't undo a "share off" made meanwhile. */
export function updateShare(dir: string, change: (s: ShareState) => ShareState): ShareState | undefined {
  const s = readShare(dir);
  if (!s) return undefined;
  const next = change(s);
  writeShare(dir, next);
  return next;
}

export const sharingOn = (s: ShareState | undefined): boolean =>
  s?.consent === "on" && s.consentVersion === CONSENT_VERSION && !!s.installId && !!s.salt && !!s.enabledAt;

/** Their words may be sent only with sharing on and a recorded yes to this too. */
export const textOn = (s: ShareState | undefined): boolean => sharingOn(s) && s!.text === "on" && s!.textVersion === TEXT_CONSENT_VERSION && !!s!.textEnabledAt;

/** Sharing, and not yet asked about words (or said yes to older wording). */
export const needsTextAsk = (s: ShareState | undefined): boolean => sharingOn(s) && (s!.text === undefined || (s!.text === "on" && s!.textVersion !== TEXT_CONSENT_VERSION));

/** The batch with every explanation taken out. */
export function withoutWords(p: Payload): Payload {
  const { textConsent: _t, ...rest } = p;
  return { ...rest, examples: p.examples.map(({ words: _w, ...e }) => e) };
}

/** The second answer. A no also takes explanations out of anything still waiting. */
export function setText(dir: string, on: boolean, now: Date = new Date()): ShareState | undefined {
  const next = updateShare(dir, (cur) => {
    const { textEnabledAt, ...rest } = cur;
    return { ...rest, text: on ? "on" : "off", textVersion: TEXT_CONSENT_VERSION, textAnsweredAt: now.toISOString(), ...(on ? { textEnabledAt: cur.text === "on" && textEnabledAt ? textEnabledAt : now.toISOString() } : {}) };
  });
  if (!on) {
    for (const file of queued(dir)) {
      try {
        const p = JSON.parse(readFileSync(file, "utf8")) as Payload;
        if (validatePayload(p) === null) writeFileSync(file, JSON.stringify(withoutWords(p)), { mode: 0o600 });
        else rmSync(file, { force: true });
      } catch {
        rmSync(file, { force: true });
      }
    }
  }
  return next;
}

/** Never answered (or answered yes to older wording). */
export const needsAsking = (s: ShareState | undefined): boolean => !s || (s.consent === "on" && s.consentVersion !== CONSENT_VERSION);

const set = (v: string | undefined): boolean => v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";

/** The environment setting that rules sharing out here, if one does. */
export function envOptOut(env: NodeJS.ProcessEnv = process.env): "PERSONIFY_NO_SHARE" | "DO_NOT_TRACK" | "CI" | undefined {
  if (set(env.PERSONIFY_NO_SHARE)) return "PERSONIFY_NO_SHARE";
  if (set(env.DO_NOT_TRACK)) return "DO_NOT_TRACK";
  return env.CI !== undefined && env.CI !== "" ? "CI" : undefined;
}

export function turnOn(dir: string, now: Date = new Date()): ShareState {
  const prev = readShare(dir);
  if (sharingOn(prev)) return prev!;
  const next: ShareState = {
    consent: "on",
    consentVersion: CONSENT_VERSION,
    answeredAt: now.toISOString(),
    enabledAt: now.toISOString(),
    installId: prev?.installId ?? randomUUID(),
    salt: prev?.salt ?? randomBytes(32).toString("hex"),
    ...(prev?.lastSentAt ? { lastSentAt: prev.lastSentAt } : {}),
  };
  // Nothing built under an earlier yes goes out under this one.
  clearQueue(dir);
  writeShare(dir, next);
  return next;
}

/** Stops sending and drops what was waiting. The id is kept so `share --delete` can still use it. */
export function turnOff(dir: string, now: Date = new Date()): ShareState {
  const prev = readShare(dir);
  const next: ShareState = {
    consent: "off",
    consentVersion: CONSENT_VERSION,
    answeredAt: now.toISOString(),
    ...(prev?.installId ? { installId: prev.installId } : {}),
    ...(prev?.salt ? { salt: prev.salt } : {}),
    ...(prev?.lastSentAt ? { lastSentAt: prev.lastSentAt } : {}),
  };
  writeShare(dir, next);
  clearQueue(dir);
  return next;
}

export const queueDir = (dir: string): string => join(dir, QUEUE_DIR);

/** Oldest first. */
export function queued(dir: string): string[] {
  try {
    return readdirSync(queueDir(dir)).filter((f) => f.endsWith(".json")).sort().map((f) => join(queueDir(dir), f));
  } catch {
    return [];
  }
}

export const clearQueue = (dir: string): void => rmSync(queueDir(dir), { recursive: true, force: true });
