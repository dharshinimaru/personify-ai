/** The collection endpoint, run in this process against an in-process Postgres. */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../../server/share/lib/db.js";
import { makeDelete, makeIngest, makeSummary, RATE_LIMIT } from "../../server/share/lib/handlers.js";
import { shareCommand } from "../../src/cli/shareCmd.js";
import { buildPayload } from "../../src/share/build.js";
import { MAX_PAYLOAD_BYTES, type Payload } from "../../src/share/schema.js";
import { shareTick } from "../../src/share/send.js";
import { readShare, setText, turnOn } from "../../src/share/state.js";
import { tempHome } from "../cli/helpers.js";
import { seed } from "./seed.js";

const sql = readFileSync(new URL("../../server/share/schema.sql", import.meta.url), "utf8");
let pg: PGlite;
let db: Db;
beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(sql);
  await pg.exec(sql); // safe to run again
  db = {
    query: (q, p) => pg.query(q, p as unknown[]),
    transaction: (fn) => pg.transaction((tx) => fn((q, p) => tx.query(q, p as unknown[]))) as Promise<never>,
  };
});
afterAll(() => pg.close());
beforeEach(() => pg.exec("delete from installs; delete from deleted_installs;"));

const TOKEN = "an-admin-token-for-tests";
const post = (handler: (r: Request) => Promise<Response>, body: unknown, gzip = true) => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return handler(new Request("http://x/api", { method: "POST", headers: { "content-type": "application/json" }, body: gzip ? new Uint8Array(gzipSync(text)) : text }));
};
const summary = async (token = TOKEN) => {
  const r = await makeSummary(db, () => TOKEN)(new Request("http://x/api/summary", { headers: { authorization: `Bearer ${token}` } }));
  return { status: r.status, body: (await r.json()) as any };
};
const n = async (table: string): Promise<number> => Number((await pg.query<{ n: string }>(`select count(*) as n from ${table}`)).rows[0]!.n);

/** A real payload from seeded records, with an experiment running. */
function payload(opts: { words?: boolean } = {}): Payload {
  const t = tempHome();
  const now = new Date();
  const ts = new Date(now.getTime() - 1000).toISOString();
  const store = seed(t.env, ts);
  store.setKv("v3_experiment", JSON.stringify({ running: true, unit: "session", startedAt: ts, on: 1, off: 0, repos: {} }));
  store.setKv("v3:s:sess-initech-1", JSON.stringify({ arm: "on" }));
  turnOn(t.env.personifyDir, new Date(now.getTime() - 3_600_000));
  if (opts.words) setText(t.env.personifyDir, true, new Date(now.getTime() - 3_600_000));
  // Early in the UTC day the hour back is yesterday: the records still count.
  const p = buildPayload({ store, env: t.env, state: readShare(t.env.personifyDir)!, now }).batches[0]!;
  store.close();
  t.cleanup();
  return p;
}

describe("the schema", () => {
  it("is the same file on both sides", () => {
    const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
    expect(read("../../server/share/lib/schema.ts")).toBe(read("../../src/share/schema.ts"));
  });
});

describe("ingest", () => {
  it("stores a batch once, however many times it arrives", async () => {
    const p = payload();
    const ingest = makeIngest(db);
    expect((await post(ingest, p)).status).toBe(200);
    expect((await post(ingest, p, false)).status).toBe(200);
    expect(await n("installs")).toBe(1);
    expect(await n("daily_numbers")).toBe(p.days.length);
    expect(await n("examples")).toBe(p.examples.length);
  });

  it("keeps their words apart, and only from a payload that says they agreed", async () => {
    const ingest = makeIngest(db);
    const p = payload({ words: true });
    const { textConsent: _, ...without } = p;
    expect((await post(ingest, without)).status).toBeGreaterThanOrEqual(400);
    expect(await n("installs")).toBe(0);

    expect((await post(ingest, p)).status).toBe(200);
    expect((await post(ingest, p)).status).toBe(200);
    const rows = (await pg.query<{ reason: string; condition: string }>("select reason, condition from example_words")).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reason).toContain("<name> release goes out");
    expect(rows[0]!.condition).toContain("signed off");
    expect(await n("examples where data ? 'words'")).toBe(0);
    expect(await n("examples where data ? 'later'")).toBe(1);
    expect(await n("installs where text_consent")).toBe(1);

    // A batch without the second yes records that, and touches no words.
    expect((await post(ingest, payload())).status).toBe(200);
    expect(await n("example_words")).toBe(1);

    // The same example sent again with no words any more takes them away.
    const bare = { ...p, examples: p.examples.map(({ words: _w, ...e }) => e) };
    expect((await post(ingest, bare)).status).toBe(200);
    expect(await n("example_words")).toBe(0);

    await post(ingest, p);
    await post(makeDelete(db), { installId: p.install.id });
    expect(await n("example_words")).toBe(0);
  });

  it("refuses unknown fields, wrong values and junk, and stores none of it", async () => {
    const p = payload() as any;
    const ingest = makeIngest(db);
    for (const bad of [{ ...p, note: "hi" }, { ...p, install: { ...p.install, hostname: "x" } }, { ...p, examples: [{ ...p.examples[0], shape: "git push initech" }] }, { ...p, schema: 2 }, "not json"]) {
      const r = await post(ingest, bad);
      expect([400, 422]).toContain(r.status);
      expect(await r.text()).not.toContain("initech");
    }
    expect(await n("installs")).toBe(0);
  });

  it("refuses more than 1 MB, zipped or not", async () => {
    const huge = " ".repeat(MAX_PAYLOAD_BYTES + 1);
    expect((await post(makeIngest(db), huge, false)).status).toBe(413);
    expect((await post(makeIngest(db), huge)).status).toBe(413);
  });

  it("limits each install, and one install's limit isn't another's", async () => {
    const p = payload();
    const small = { ...p, days: [], examples: [] };
    const ingest = makeIngest(db);
    for (let i = 0; i < RATE_LIMIT; i++) expect((await post(ingest, small)).status).toBe(200);
    expect((await post(ingest, small)).status).toBe(429);
    expect((await post(ingest, { ...small, install: { ...small.install, id: "11111111-1111-4111-8111-111111111111" } })).status).toBe(200);
    await pg.exec("update installs set window_start = now() - interval '2 hours'");
    expect((await post(ingest, small)).status).toBe(200);
  });

  it("a database problem is a 500 that says nothing", async () => {
    const broken: Db = { query: async () => Promise.reject(new Error("secret host db.internal")), transaction: async () => Promise.reject(new Error("secret host db.internal")) };
    const r = await post(makeIngest(broken), payload());
    expect(r.status).toBe(500);
    expect(await r.text()).toBe('{"error":"internal"}');
  });
});

describe("delete", () => {
  it("removes everything under the id and keeps a late send from putting it back", async () => {
    const p = payload();
    await post(makeIngest(db), p);
    expect((await post(makeDelete(db), { installId: p.install.id })).status).toBe(200);
    for (const table of ["installs", "daily_numbers", "examples"]) expect(await n(table)).toBe(0);
    expect((await post(makeIngest(db), p)).status).toBe(410);
    expect(await n("installs")).toBe(0);
    expect((await post(makeDelete(db), { installId: "x" })).status).toBe(422);
  });
});

describe("summary", () => {
  it("needs the token, and is closed when none is set", async () => {
    expect((await summary("wrong")).status).toBe(401);
    const open = await makeSummary(db, () => undefined)(new Request("http://x", { headers: { authorization: "Bearer " } }));
    expect(open.status).toBe(401);
  });

  it("adds up installs, accuracy by kind and the experiment", async () => {
    const p = payload();
    const ingest = makeIngest(db);
    await post(ingest, p);
    await post(ingest, { ...p, install: { ...p.install, id: "11111111-1111-4111-8111-111111111111" } });
    await pg.exec("update installs set last_seen = now() - interval '30 days' where install_id = '11111111-1111-4111-8111-111111111111'");
    const { status, body } = await summary();
    expect(status).toBe(200);
    expect(body.installs).toBe(2);
    expect(body.activeLast7Days).toBe(1);
    const mine = p.days.flatMap((d) => d.kinds).filter((k) => k.kind === "git");
    const git = body.kinds.find((k: any) => k.kind === "git");
    expect(git).toMatchObject({ installs: 2, checked: 2 * mine.reduce((s, k) => s + k.checked, 0), right: 2 * mine.reduce((s, k) => s + k.right, 0) });
    expect(git.accuracy).toBeCloseTo(git.right / git.checked, 2);
    expect(body.experiment.on).toMatchObject({ installs: 2, turns: 2, accepted: 0, acceptedShare: 0 });
    expect(JSON.stringify(body)).not.toContain(p.install.id);
  });
});

describe("the client against the endpoint", () => {
  it("sends, is stored, and deletes", async () => {
    const routes: Record<string, (r: Request) => Promise<Response>> = { "/api/ingest": makeIngest(db), "/api/delete": makeDelete(db) };
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const out = await routes[req.url!]!(new Request(`http://x${req.url}`, { method: "POST", body: new Uint8Array(Buffer.concat(chunks)) }));
      res.writeHead(out.status).end(await out.text());
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/ingest`;
    const t = tempHome();
    const now = new Date();
    const store = seed(t.env, new Date(now.getTime() - 1000).toISOString());
    turnOn(t.env.personifyDir, new Date(now.getTime() - 90_000_000));
    expect(await shareTick(store, t.env, { url, now, processEnv: {} })).toBe("sent");
    expect(await n("installs")).toBe(1);
    expect(await n("examples")).toBeGreaterThan(10);
    expect((await shareCommand(["--delete"], t.env, { url, processEnv: {} })).code).toBe(0);
    expect(await n("installs")).toBe(0);
    store.close();
    t.cleanup();
    server.closeAllConnections();
    server.close();
  });
});
