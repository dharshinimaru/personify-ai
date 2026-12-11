/**
 * The three endpoints. Web `Request` in, `Response` out, so the same code runs on Vercel and in tests.
 * Nothing about the caller (address, headers) is stored or logged, and errors never echo what was sent.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { gunzipSync } from "node:zlib";
import type { Db } from "./db.js";
import { MAX_PAYLOAD_BYTES, UUID, validatePayload, type Payload } from "./schema.js";

/** Requests one install may make in an hour. A normal one makes about one a day. */
export const RATE_LIMIT = 30;

const reply = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The JSON body, gzipped or not, at most MAX_PAYLOAD_BYTES either way. */
async function readJson(req: Request): Promise<unknown> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_PAYLOAD_BYTES) throw new Refused(413, "too large");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (const reader = req.body?.getReader(); reader; ) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_PAYLOAD_BYTES) {
      await reader.cancel();
      throw new Refused(413, "too large");
    }
    chunks.push(value);
  }
  let bytes: Buffer = Buffer.concat(chunks);
  // By its first two bytes: a platform in front may already have unzipped it.
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try {
      bytes = gunzipSync(bytes, { maxOutputLength: MAX_PAYLOAD_BYTES });
    } catch (e) {
      throw new Refused((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" ? 413 : 400, "unreadable");
    }
  }
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Refused(400, "not JSON");
  }
}

const handle = (fn: (req: Request) => Promise<Response>) => async (req: Request): Promise<Response> => {
  try {
    return await fn(req);
  } catch (e) {
    if (e instanceof Refused) return reply(e.status, { error: e.message });
    console.error("request failed");
    return reply(500, { error: "internal" });
  }
};

export function makeIngest(db: Db) {
  return handle(async (req) => {
    const body = await readJson(req);
    const bad = validatePayload(body);
    if (bad) throw new Refused(422, bad);
    // Validation has already refused any words that came without the second consent.
    const { install, days, examples, textConsent } = body as Payload;
    return db.transaction(async (query) => {
      const gone = await query("select 1 from deleted_installs where install_id = $1", [install.id]);
      if (gone.rows.length) return reply(410, { error: "deleted" });
      const { rows } = await query(
        `insert into installs (install_id, version, os, os_major, node_major, agents, model, days_since_install, consent_version, window_count)
         values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, 1)
         on conflict (install_id) do update set
           last_seen = now(), version = excluded.version, os = excluded.os, os_major = excluded.os_major, node_major = excluded.node_major,
           agents = excluded.agents, model = excluded.model, days_since_install = excluded.days_since_install, consent_version = excluded.consent_version,
           window_start = case when installs.window_start < now() - interval '1 hour' then now() else installs.window_start end,
           window_count = case when installs.window_start < now() - interval '1 hour' then 1 else installs.window_count + 1 end
         returning window_count`,
        [install.id, install.version, install.os, install.osMajor, install.nodeMajor, JSON.stringify(install.agents), install.model, install.daysSinceInstall, install.consentVersion],
      );
      if (Number(rows[0]!.window_count) > RATE_LIMIT) return reply(429, { error: "too many requests" });
      await query("update installs set text_consent = $2 where install_id = $1", [install.id, textConsent === true]);
      // A day or an example sent again replaces what was there, so a retry never counts twice.
      for (const d of days)
        await query(
          `insert into daily_numbers (install_id, day, data) values ($1, $2, $3::jsonb)
           on conflict (install_id, day) do update set data = excluded.data, updated_at = now()`,
          [install.id, d.date, JSON.stringify(d)],
        );
      if (examples.length) {
        const latest = [...new Map(examples.map((e) => [e.id, e])).values()];
        // Words are kept apart, so everything else can be read without them.
        const unique = latest.map(({ words: _w, ...e }) => e);
        await query(
          `insert into examples (install_id, example_id, day, data)
           select $1, x->>'id', (x->>'date')::date, x from jsonb_array_elements($2::jsonb) as x
           on conflict (install_id, example_id) do update set data = excluded.data, day = excluded.day, updated_at = now()`,
          [install.id, JSON.stringify(unique)],
        );
        if (textConsent === true) {
          // An example sent again says what its words are now, including none.
          await query("delete from example_words where install_id = $1 and example_id in (select jsonb_array_elements_text($2::jsonb))", [install.id, JSON.stringify(latest.map((e) => e.id))]);
          const worded = latest.flatMap((e) => (e.words ? [{ id: e.id, ...e.words }] : []));
          if (worded.length)
            await query(
              `insert into example_words (install_id, example_id, reason, condition)
               select $1, x->>'id', x->>'reason', x->>'condition' from jsonb_array_elements($2::jsonb) as x`,
              [install.id, JSON.stringify(worded)],
            );
        }
      }
      return reply(200, { ok: true });
    });
  });
}

export function makeDelete(db: Db) {
  return handle(async (req) => {
    const body = (await readJson(req)) as Record<string, unknown> | null;
    const id = body?.installId;
    if (!body || Object.keys(body).length !== 1 || typeof id !== "string" || !UUID.test(id)) throw new Refused(422, "expected installId");
    await db.transaction(async (query) => {
      // Days and examples go with it (on delete cascade).
      await query("delete from installs where install_id = $1", [id]);
      await query("insert into deleted_installs (install_id) values ($1) on conflict do nothing", [id]);
    });
    return reply(200, { ok: true });
  });
}

const digest = (s: string): Buffer => createHash("sha256").update(s).digest();
const count = (v: unknown): number => Number(v ?? 0);
const share = (right: number, of: number): number | null => (of ? Math.round((right / of) * 1000) / 1000 : null);

/** Totals across installs. Nothing per person. */
export function makeSummary(db: Db, adminToken: () => string | undefined = () => process.env.ADMIN_TOKEN) {
  return handle(async (req) => {
    const token = adminToken();
    // No token configured: closed, not open.
    if (!token || token.length < 16 || !timingSafeEqual(digest(req.headers.get("authorization") ?? ""), digest(`Bearer ${token}`))) throw new Refused(401, "unauthorized");
    const installs = (await db.query("select count(*) as n, count(*) filter (where last_seen > now() - interval '7 days') as active from installs")).rows[0]!;
    const kinds = await db.query(
      `select k->>'kind' as kind, count(distinct install_id) as installs, sum((k->>'checked')::int) as checked,
              sum((k->>'right')::int) as right_count, sum((k->>'wouldAct')::int) as would_act
       from daily_numbers, jsonb_array_elements(data->'kinds') as k
       group by 1 having sum((k->>'checked')::int) > 0 order by 1`,
    );
    const arms = await db.query(
      `select arm, count(distinct install_id) as installs, sum((data->'experiment'->arm->>'sessions')::int) as sessions,
              sum((data->'experiment'->arm->>'turns')::int) as turns, sum((data->'experiment'->arm->>'accepted')::int) as accepted
       from daily_numbers, (values ('on'), ('off')) as a(arm)
       where jsonb_typeof(data->'experiment') = 'object' group by arm`,
    );
    const arm = (name: string) => {
      const r = arms.rows.find((x) => x.arm === name);
      const turns = count(r?.turns);
      const accepted = count(r?.accepted);
      return { installs: count(r?.installs), sessions: count(r?.sessions), turns, accepted, acceptedShare: share(accepted, turns) };
    };
    return reply(200, {
      installs: count(installs.n),
      activeLast7Days: count(installs.active),
      kinds: kinds.rows.map((r) => ({ kind: r.kind, installs: count(r.installs), checked: count(r.checked), right: count(r.right_count), wouldAct: count(r.would_act), accuracy: share(count(r.right_count), count(r.checked)) })),
      experiment: { on: arm("on"), off: arm("off") },
    });
  });
}
