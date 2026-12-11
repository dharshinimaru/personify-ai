/** Queued once a day, gzipped, retried, given up after a week; only ever to the local stand-in here. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shareCommand } from "../../src/cli/shareCmd.js";
import { createAuditLog } from "../../src/ingest/privacy/audit.js";
import { countError, errorCodeOf } from "../../src/share/errors.js";
import { deleteShared, deleteUrl, DEFAULT_SHARE_URL, nextPayload, safeUrl, shareTick, shareUrl } from "../../src/share/send.js";
import { queued, queueDir, readShare, sharingOn, turnOff, turnOn } from "../../src/share/state.js";
import type { Store } from "../../src/daemon/store.js";
import { tempHome } from "../cli/helpers.js";
import { fakeEndpoint, SECRETS, seed, type Fake } from "./seed.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = new Date("2026-06-10T08:00:00.000Z");
const at = (ms: number): Date => new Date(T0.getTime() + ms);

let t: ReturnType<typeof tempHome>;
let store: Store;
let fake: Fake;
beforeEach(async () => {
  t = tempHome();
  store = seed(t.env, at(HOUR).toISOString());
  fake = await fakeEndpoint();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fake.close();
  store.close();
  t.cleanup();
});

const tick = (ms: number, extra: object = {}) => shareTick(store, t.env, { url: fake.url, now: at(ms), processEnv: {}, ...extra });
const shareLog = () => createAuditLog({ path: t.env.auditPath }).read().flatMap((e) => (e.kind === "share" ? [e] : []));

describe("sending", () => {
  it("sends nothing without a yes", async () => {
    expect(await tick(2 * DAY)).toBe("off");
    turnOff(t.env.personifyDir, T0);
    expect(await tick(2 * DAY)).toBe("off");
    expect(fake.got).toEqual([]);
    expect(queued(t.env.personifyDir)).toEqual([]);
  });

  it("sends nothing when the environment says not to", async () => {
    turnOn(t.env.personifyDir, T0);
    for (const processEnv of [{ PERSONIFY_NO_SHARE: "1" }, { DO_NOT_TRACK: "1" }, { CI: "true" }]) expect(await tick(2 * DAY, { processEnv })).toBe("off");
    expect(fake.got).toEqual([]);
  });

  it("once a day, gzipped, exactly what the preview showed", async () => {
    turnOn(t.env.personifyDir, T0);
    expect(await tick(2 * HOUR)).toBe("idle"); // not due yet
    const preview = nextPayload(store, t.env, at(DAY))!;
    expect(await tick(DAY)).toBe("sent");
    expect(fake.got).toHaveLength(1);
    const { path, body, headers } = fake.got[0]!;
    expect(path).toBe("/api/ingest");
    expect(headers["content-encoding"]).toBe("gzip");
    expect(JSON.parse(body)).toEqual(preview);
    for (const s of [...SECRETS, t.home, readShare(t.env.personifyDir)!.salt!]) expect(body.toLowerCase()).not.toContain(s.toLowerCase());
    expect(queued(t.env.personifyDir)).toEqual([]);
    expect(readShare(t.env.personifyDir)!.lastSentAt).toBe(at(DAY).toISOString());
    expect(shareLog()).toEqual([expect.objectContaining({ result: "sent", status: 200 })]);
    expect(await tick(DAY + HOUR)).toBe("idle");
    expect(await tick(2 * DAY)).toBe("sent");
    expect(JSON.parse(fake.got[1]!.body).examples).toEqual([]);
  });

  it("retries with backoff, keeps the same batch, and logs the failure", async () => {
    turnOn(t.env.personifyDir, T0);
    fake.status = 503;
    expect(await tick(DAY)).toBe("retry");
    expect(await tick(DAY + 5 * 60_000)).toBe("retry"); // too soon: nothing sent
    expect(fake.got).toHaveLength(1);
    expect(await tick(DAY + 20 * 60_000)).toBe("retry");
    expect(fake.got).toHaveLength(2);
    const s = readShare(t.env.personifyDir)!;
    expect(s.failures).toBe(2);
    expect(Date.parse(s.nextAttemptAt!) - at(DAY + 20 * 60_000).getTime()).toBe(30 * 60_000);
    expect(nextPayload(store, t.env, at(DAY + HOUR))).toEqual(JSON.parse(fake.got[0]!.body));
    expect(shareLog().map((e) => [e.result, e.status])).toEqual([["failed", 503], ["failed", 503]]);
    fake.status = 200;
    expect(await tick(DAY + 2 * HOUR)).toBe("sent");
    expect(readShare(t.env.personifyDir)!.failures).toBeUndefined();
  });

  it("offline counts as a failure and gives up after 7 days", async () => {
    turnOn(t.env.personifyDir, T0);
    const offline = { url: "http://127.0.0.1:9/api/ingest" };
    expect(await tick(DAY, offline)).toBe("retry");
    expect(queued(t.env.personifyDir)).toHaveLength(1);
    await tick(DAY + 7 * DAY + HOUR, offline);
    expect(shareLog().map((e) => e.result)).toContain("gave_up");
  });

  it("drops a batch the server will never take", async () => {
    turnOn(t.env.personifyDir, T0);
    fake.status = 422;
    await tick(DAY);
    expect(queued(t.env.personifyDir)).toEqual([]);
    expect(shareLog().map((e) => e.result)).toEqual(["refused"]);
  });

  it("an id the server has deleted is replaced, not retried forever", async () => {
    const id = turnOn(t.env.personifyDir, T0).installId;
    fake.status = 410;
    await tick(DAY);
    expect(queued(t.env.personifyDir)).toEqual([]);
    expect(readShare(t.env.personifyDir)!.installId).not.toBe(id);
  });

  it("nothing queued under an earlier yes goes out under a new one", async () => {
    turnOn(t.env.personifyDir, T0);
    fake.status = 500;
    await tick(DAY);
    const left = readFileSync(queued(t.env.personifyDir)[0]!, "utf8");
    turnOff(t.env.personifyDir, at(DAY + HOUR));
    // As if a send being built just then had written its file after "share off".
    mkdirSync(queueDir(t.env.personifyDir), { recursive: true });
    writeFileSync(join(queueDir(t.env.personifyDir), "1-000.json"), left);
    turnOn(t.env.personifyDir, at(DAY + 2 * HOUR));
    expect(queued(t.env.personifyDir)).toEqual([]);
  });

  it("only over HTTPS, or to this machine", async () => {
    expect(safeUrl("https://example.com/api/ingest")).toBe(true);
    expect(safeUrl("http://127.0.0.1:1/api/ingest")).toBe(true);
    expect(safeUrl("http://example.com/api/ingest")).toBe(false);
    expect(safeUrl("file:///etc/passwd")).toBe(false);
    turnOn(t.env.personifyDir, T0);
    const sent = vi.fn();
    expect(await tick(DAY, { url: "http://example.com/api/ingest", fetch: sent })).toBe("retry");
    expect(sent).not.toHaveBeenCalled();
    vi.stubEnv("PERSONIFY_SHARE_URL", "");
    expect(shareUrl()).toBe(DEFAULT_SHARE_URL);
    expect(deleteUrl()).toBe("https://personify-share.vercel.app/api/delete");
  });

  it("share off between queueing and sending: nothing leaves", async () => {
    turnOn(t.env.personifyDir, T0);
    fake.status = 500;
    await tick(DAY);
    turnOff(t.env.personifyDir, at(DAY + HOUR));
    expect(queued(t.env.personifyDir)).toEqual([]);
    expect(await tick(3 * DAY)).toBe("off");
    expect(fake.got).toHaveLength(1);
  });

  it("counts failures by code only while sharing", () => {
    expect(errorCodeOf("engine timeout event=PreToolUse kind=pre_tool")).toBe("engine_timeout");
    expect(errorCodeOf("auto-answered permission type=scope")).toBeUndefined();
    countError(t.env.personifyDir, "engine_error", at(HOUR));
    turnOn(t.env.personifyDir, T0);
    countError(t.env.personifyDir, "engine_timeout", at(HOUR));
    countError(t.env.personifyDir, "engine_timeout", at(HOUR));
    expect(nextPayload(store, t.env, at(2 * HOUR))!.days[0]!.errors).toEqual([{ code: "engine_timeout", n: 2 }]);
  });
});

describe("share --delete", () => {
  it("asks the server to delete the id, turns sharing off and forgets the id", async () => {
    const id = turnOn(t.env.personifyDir, T0).installId;
    await tick(DAY);
    const r = await shareCommand(["--delete"], t.env, { url: fake.url, now: at(2 * DAY), processEnv: {} });
    expect(r.code).toBe(0);
    expect(fake.got.at(-1)!.path).toBe("/api/delete");
    expect(JSON.parse(fake.got.at(-1)!.body)).toEqual({ installId: id });
    expect(sharingOn(readShare(t.env.personifyDir))).toBe(false);
    expect(readShare(t.env.personifyDir)!.installId).toBeUndefined();
    expect(readFileSync(t.env.auditPath, "utf8")).toContain('"result":"deleted"');
    expect(turnOn(t.env.personifyDir).installId).not.toBe(id);
  });

  it("when the server can't be reached it says so and keeps the id to try again", async () => {
    const id = turnOn(t.env.personifyDir, T0).installId;
    fake.status = 500;
    expect(await deleteShared(t.env, { url: fake.url })).toBe("failed");
    expect(readShare(t.env.personifyDir)).toMatchObject({ consent: "off", installId: id });
    fake.status = 200;
    expect(await deleteShared(t.env, { url: fake.url })).toBe("deleted");
  });

  it("with nothing ever shared there is nothing to ask for", async () => {
    expect(await deleteShared(t.env, { url: fake.url })).toBe("nothing");
    expect(fake.got).toEqual([]);
  });
});
