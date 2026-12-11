/** What can be sent: only allowlisted fields, with none of your text in them. */
import { hostname, userInfo } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { buildPayload, serialize } from "../../src/share/build.js";
import { validatePayload, type Payload } from "../../src/share/schema.js";
import { commandShape } from "../../src/share/shape.js";
import { readShare, setText, turnOn } from "../../src/share/state.js";
import { pauseRepo } from "../../src/daemon/optOut.js";
import { makeRepo, tempHome } from "../cli/helpers.js";
import { NASTY_COMMANDS, record, SECRETS, seed } from "./seed.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

const HOUR = 3_600_000;
const T0 = new Date("2026-06-10T08:00:00.000Z");
const later = (h: number): Date => new Date(T0.getTime() + h * HOUR);

function built(ts = later(1).toISOString()) {
  t = tempHome();
  const store = seed(t.env, ts);
  turnOn(t.env.personifyDir, T0);
  const state = readShare(t.env.personifyDir)!;
  const out = buildPayload({ store, env: t.env, state, now: later(2) });
  return { store, state, ...out };
}

const expectClean = (text: string, home: string, salt: string): void => {
  const low = text.toLowerCase();
  for (const s of [...SECRETS, home, salt, hostname(), userInfo().username]) expect(low, `leaked: ${s}`).not.toContain(s.toLowerCase());
};

describe("nothing of yours is in the payload", () => {
  it("records full of secrets, paths and prompt text", () => {
    const { batches, state, store } = built();
    const text = batches.map(serialize).join("\n");
    expect(batches[0]!.examples.length).toBeGreaterThan(NASTY_COMMANDS.length);
    expectClean(text, t.home, state.salt!);
    expectClean(JSON.stringify(batches, null, 2), t.home, state.salt!);
    store.close();
  });

  it("the decision record goes as closed values and counts", () => {
    const { batches, store } = built();
    const e = batches[0]!.examples.find((x) => x.later !== undefined)!;
    expect(e).toMatchObject({
      situation: { taskType: "fix", language: "typescript", framework: "next", stage: "prototype", testsExist: true, testsRun: false, away: false, deadline: true },
      choices: { family: "approach", agent: "own", person: "other" },
      strength: { pace: "immediate", words: "never" },
      later: { status: "reverted", by: "user" },
      overridden: true,
    });
    // Nothing in their words, since only the first question was answered.
    expect(e.words).toBeUndefined();
    expect(batches[0]!.textConsent).toBeUndefined();
    const text = batches.map(serialize).join("\n");
    for (const s of ["answerSeconds", "touched", "offered", "release goes out", "signed off", "0123456789abcdef", "1a2b3c4d"]) expect(text, s).not.toContain(s);
    store.close();
  });

  it("with the second yes, their words go scrubbed, and only those said since", () => {
    const ask = (textFrom: Date) => {
      t = tempHome();
      const store = seed(t.env, later(1).toISOString());
      turnOn(t.env.personifyDir, T0);
      setText(t.env.personifyDir, true, textFrom);
      const out = buildPayload({ store, env: t.env, state: readShare(t.env.personifyDir)!, now: later(2) });
      store.close();
      return out.batches[0]!;
    };

    const p = ask(T0);
    expect(p.textConsent).toBe(true);
    const words = p.examples.flatMap((e) => (e.words ? [e.words] : []));
    expect(words).toHaveLength(1);
    expect(words[0]!.reason).toBe("because the <name> release goes out this week and <name> said never push there without asking first, since it is hard to undo once other people have pulled the change, see and");
    expect(words[0]!.condition).toBe("whether <name> has already signed off on the new <name> contract for this week and the one after it, because without that the work would have to be done over again, see");
    expectClean(serialize(p), t.home, readShare(t.env.personifyDir)!.salt!);
    // Without the flag, the same words are refused.
    const { textConsent: _, ...without } = p;
    expect(validatePayload(without as Payload)).toMatch(/words: not agreed to/);
    expect(() => serialize(without as Payload)).toThrow(/not sendable/);
    for (const reason of ["see src/pricing", "mail a@b", "x".repeat(201), "api.internal.example", "card 4111111111"]) {
      const bad = structuredClone(p) as any;
      bad.examples.find((e: any) => e.words).words.reason = reason;
      expect(validatePayload(bad), reason).not.toBeNull();
    }
    t.cleanup();

    // Said before the second yes: it stays here.
    expect(ask(later(1.5)).examples.some((e) => e.words)).toBe(false);
  });

  it("command shapes keep the tool's own words and nothing else", () => {
    expect(commandShape("git push --force origin feature/acme-merger")).toBe("git push --force <ref> <ref>");
    expect(commandShape("git add src/pricing.ts")).toBe("git add <path>");
    expect(commandShape("npm run deploy:acme")).toBe("npm run");
    expect(commandShape("npm run acme")).toBe("npm run <arg>");
    expect(commandShape("npm run build && rm -rf clients/hooli")).toBe("npm run build ; rm -rf <path>");
    expect(commandShape("gh pr create --title Hooli")).toBe("gh pr create <flag> <arg>");
    expect(commandShape("./deploy-acme.sh --acme-prod")).toBe("<cmd> <flag>");
    expect(commandShape("git initech push")).toBe("git <arg> <arg>");
    for (const c of NASTY_COMMANDS) {
      const s = commandShape(c) ?? "";
      for (const bad of SECRETS.filter((x) => x !== "@")) expect(s.toLowerCase(), c).not.toContain(bad.toLowerCase());
    }
  });

  it("a made-up field or a word of yours is refused, not sent", () => {
    const { batches, store } = built();
    const good = batches[0]!;
    expect(validatePayload(good)).toBeNull();
    const tamper = (change: (p: any) => void): Payload => {
      const p = structuredClone(good) as any;
      change(p);
      return p;
    };
    const bad = [
      tamper((p) => (p.prompt = "hello")),
      tamper((p) => (p.install.hostname = "x")),
      tamper((p) => (p.install.model = "wile/initech")),
      tamper((p) => (p.install.version = "0.3.0-acme")),
      tamper((p) => (p.examples[0].repo = "acme-payments")),
      tamper((p) => (p.examples[0].shape = "git push acme")),
      tamper((p) => (p.examples[0].tool = "mcp__initech__x")),
      tamper((p) => (p.examples[0].features.path = "src")),
      tamper((p) => (p.days[0].errors = [{ code: "ENOENT /Users/x", n: 1 }])),
      tamper((p) => (p.days[0].date = "initech")),
    ];
    for (const p of bad) {
      expect(validatePayload(p)).not.toBeNull();
      expect(() => serialize(p)).toThrow(/not sendable/);
      // The reason says where, never what.
      expect(validatePayload(p)!.toLowerCase()).not.toMatch(/initech|acme|wile/);
    }
    store.close();
  });

  it("sends the numbers it says it sends", () => {
    const { batches, store } = built();
    const p = batches[0]!;
    expect(p.install.model).toBe("other");
    expect(p.install.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(p.days).toHaveLength(1);
    const day = p.days[0]!;
    expect(day.date).toBe("2026-06-10");
    expect(day.sessions).toBe(1);
    expect(day.steps).toBeGreaterThan(0);
    expect(day.done.letThrough).toBeGreaterThan(0);
    expect(day.rework).toEqual({ turns: 1, reworked: 1 });
    expect(day.reviewAnswers).toBe(1);
    expect(day.latency).toContainEqual({ agent: "claude_code", event: "pre_tool", n: expect.any(Number), p50: 4, p95: 4 });
    const git = day.kinds.find((k) => k.kind === "git")!;
    expect(git.checked).toBeGreaterThan(0);
    expect(git.buckets.reduce((n, b) => n + b.n, 0)).toBe(git.checked);
    const turn = p.examples.find((e) => e.source === "turn")!;
    expect(turn.features).toEqual({ files: "2-3", newFiles: "1", lines: "11-50" });
    expect(turn.outcome).toBe("changed");
    const pre = p.examples.find((e) => e.tool === "Stop" && e.features.newDependency !== undefined)!;
    expect(pre).toMatchObject({ review: "wrong", features: { newDependency: true, ranAfterEdit: false, files: "2-3" } });
    const permission = p.examples.find((e) => e.source === "permission" && e.shape)!;
    expect(permission).toMatchObject({ shape: "git push", guess: "proceed", confidence: 0.91, outcome: "approved" });
    // Same repo, same hash; the name is nowhere.
    const repos = new Set(p.examples.map((e) => e.repo).filter(Boolean));
    expect(repos.size).toBe(1);
    store.close();
  });

  it("only what happened after you said yes, and never a paused repo", () => {
    const before = built(new Date(T0.getTime() - HOUR).toISOString());
    expect(before.batches[0]!.examples).toEqual([]);
    expect(before.batches[0]!.days).toEqual([]);
    before.store.close();
    t.cleanup();

    const { store, state } = built();
    pauseRepo(t.env.personifyDir, makeRepo(t.home, "acme-payments"));
    store.upsertV3(record({ id: "v3:other", ts: later(1).toISOString(), repo: "other-repo" }));
    const p = buildPayload({ store, env: t.env, state, now: later(2) }).batches[0]!;
    // The one turn without a repo, and the one record in a repo that isn't paused.
    expect(p.examples.filter((e) => e.repo !== null)).toHaveLength(1);
    store.close();
  });

  it("an example goes once, again only if what it says changes", () => {
    const { store, state, batches, sent } = built();
    const again = buildPayload({ store, env: t.env, state: { ...state, sent }, now: later(3) });
    expect(again.batches[0]!.examples).toEqual([]);
    expect(again.batches[0]!.days.length).toBe(1);
    store.upsertV3({ ...record({ id: "v3:nasty1", ts: later(1).toISOString(), context: `ran: ${NASTY_COMMANDS[1]}` }), verdict: "wrong", choice: "check" });
    const changed = buildPayload({ store, env: t.env, state: { ...state, sent }, now: later(4) });
    expect(changed.batches[0]!.examples).toHaveLength(1);
    expect(batches[0]!.examples.map((e) => e.id)).toContain(changed.batches[0]!.examples[0]!.id);
    store.close();
  });

  it("splits what doesn't fit into batches of at most 1 MB", () => {
    const { store, state } = built();
    for (let i = 0; i < 4000; i++) store.upsertV3(record({ id: `v3:many${i}`, ts: later(1).toISOString(), context: "ran: git push --force a b c d e f g" }));
    const { batches } = buildPayload({ store, env: t.env, state, now: later(2) });
    expect(batches.length).toBeGreaterThan(1);
    for (const b of batches) expect(Buffer.byteLength(serialize(b))).toBeLessThanOrEqual(1_000_000);
    expect(batches.reduce((n, b) => n + b.examples.length, 0)).toBeGreaterThan(4000);
    store.close();
  }, 30_000);
});
