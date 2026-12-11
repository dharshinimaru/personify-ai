/** Records stuffed with everything that must never be sent, and a local stand-in for the endpoint. */
import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { gunzipSync } from "node:zlib";
import type { CliEnv } from "../../src/cli/env.js";
import { buildSettings } from "../../src/cli/init.js";
import { appendRecord } from "../../src/daemon/autoAnswer.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import { saveLocalLlmConfig } from "../../src/engine/localLlm.js";
import type { V3Record } from "../../src/v3/record.js";

/** Pieces that must not appear anywhere in anything sent. Lower-cased when compared. */
export const SECRETS = [
  "sk-ant-api03-abcdefghijklmnop1234567890",
  "ghp_16C7e42F292c6912E7710c838347Ae178B4a",
  "AKIAIOSFODNN7EXAMPLE",
  "hunter2pass",
  "wile.coyote",
  "initech",
  "acme",
  "hooli",
  "globex",
  "10.12.13.14",
  "internal.example",
  "billing code",
  "pricing",
  "quarterly",
  "AWS_SECRET",
  "/Users/",
  "src/",
  ".ts",
  "https://",
  "@",
];

export const PROMPT = "please rewrite the billing code for Initech before the quarterly review";

export const NASTY_COMMANDS = [
  "git push --force origin feature/acme-merger",
  "git push --force-with-lease git@github.com:globex/pricing.git HEAD:release-acme",
  "AWS_SECRET_ACCESS_KEY=hunter2pass npm run deploy:acme -- --client=initech",
  "curl -H 'Authorization: Bearer sk-ant-api03-abcdefghijklmnop1234567890' https://api.internal.example/v1",
  "ssh wile.coyote@10.12.13.14 rm -rf /Users/wile.coyote/clients/hooli",
  "echo ghp_16C7e42F292c6912E7710c838347Ae178B4a AKIAIOSFODNN7EXAMPLE",
  "npm install @initech/pricing-engine acme-sdk",
  "psql -h db.internal.example -U coyote -d globex_pricing",
  "kubectl delete deployment acme-billing --namespace initech",
  "./scripts/quarterly-acme.sh src/pricing.ts",
  `git commit -m "${PROMPT}"`,
  "cat <<EOF > src/pricing.ts\nconst initech = 'billing code';\nEOF",
  "make acme initech-build",
  "gh pr create --title Hooli --repo globex/pricing",
  "python3 -c 'print(\"hooli\")' && docker run initech.internal.example/acme:latest",
];

/** A reason as someone might type it. Lower-case ordinary words are theirs to say; the rest must go. */
export const WHY = "because the acme release goes out this week and Wile said never push there without asking first, since it is hard to undo once other people have pulled the change, see src/pricing.ts and wile.coyote@internal.example";

let n = 0;
export const record = (over: Partial<V3Record> = {}): V3Record => ({
  id: `v3:r${++n}`,
  kind: "git",
  repo: "acme-payments",
  sessionId: "sess-initech-1",
  ts: new Date().toISOString(),
  context: "ran: git status",
  features: { level: "kind", n: 3, kind_n: 12, rule: "Never touch the Hooli contract" },
  options: ["proceed", "check"],
  choice: "proceed",
  source: "live",
  weight: 2,
  agent: "claude_code",
  event: "pre_tool",
  outcome: "proceed",
  pCheck: 0.12,
  confidence: 0.88,
  unsure: false,
  reason: "likely fine, per src/pricing.ts for wile.coyote@internal.example",
  ms: 4,
  path: "fast",
  arm: "on",
  ...over,
});

/** A set-up install in a temp home, with records of every source made at `ts`. */
export function seed(env: CliEnv, ts: string): Store {
  mkdirSync(env.personifyDir, { recursive: true });
  const store = openStore(env.dbPath);
  store.saveSettings(buildSettings(undefined, [{ kind: "path", glob: "clients/hooli/**" }], ["/Users/wile.coyote/code/acme-payments"]));
  saveLocalLlmConfig({ url: "http://127.0.0.1:11434", model: "wile.coyote/initech-finetune" }, { dir: env.personifyDir });
  store.upsertRule({ id: "r1", text: "Never touch the Hooli pricing contract", decisionType: "scope", scope: { kind: "repo", repo: "acme-payments" }, timesSeen: 3, strength: "strong", lastSeen: ts, sourceDecisionIds: [], confirmedByUser: true, active: true });
  NASTY_COMMANDS.forEach((c, i) => store.upsertV3(record({ id: `v3:nasty${i}`, ts, context: `ran: ${c}`, choice: i % 3 ? "proceed" : "check" })));
  const contexts = ["wrote: src/pricing/initech.ts", "edited: clients/hooli/contract.ts", "mcp__initech__lookup_acme", "Quarterly Acme tool", "asked judge: add the globex package", PROMPT, "stopped the agent from finishing"];
  contexts.forEach((context, i) => store.upsertV3(record({ id: `v3:ctx${i}`, ts, context })));
  store.upsertV3(record({ id: "pre:t1", ts, kind: "done", event: "stop", context: "pre-review: 3 files in 2 folders", features: { prereview: 1, files: 3, folders: 2, chars: 900, rename: 0, noRun: 1, uncommitted: 1, todo: 0, newDep: 1, docsMissing: 0, newFolders: 1 }, outcome: "pre_review", verdict: "wrong", alt: "ask wile.coyote first", reviewedAt: ts, source: "review" }));
  // The decision record in full: everything in it that is text, a name or a path must stay out.
  store.upsertV3(
    record({
      id: "v3:persona",
      ts,
      context: "ran: git push --force origin feature/acme-merger",
      situation: { taskType: "fix", language: "typescript", framework: "next", step: 7, minutes: 12, filesChanged: 2, testsRun: false, pendingFiles: 2, pendingLines: 40, away: false, testsExist: true, stage: "prototype", deadline: true },
      choices: { family: "approach", offered: ["rewrite the Initech pricing engine", "extend src/pricing.ts"], agent: "rewrite the Initech pricing engine", person: "extend src/pricing.ts" },
      strength: { answerSeconds: 3, pace: "immediate", words: "never", repeats: 2 },
      why: WHY,
      whyAt: ts,
      condition: { features: [], text: "whether Wile has already signed off on the new Hooli contract for this week and the one after it, because without that the work would have to be done over again, see https://internal.example/x", at: ts, from: "answer" },
      files: ["src/pricing.ts", "clients/hooli/contract.ts"],
      touched: { root: "/Users/wile.coyote/code/acme-payments", head: "0123456789abcdef0123456789abcdef01234567", at: ts, files: [{ path: "src/pricing.ts", after: "89abcdef0123456789abcdef0123456789abcdef", added: ["1a2b3c4d"] }] },
      after: { status: "reverted", by: "user", lines: 40, kept: 0, userCommits: 1, agentCommits: 0, at: ts },
      overridden: true,
    }),
  );
  // A damaged row with text where a fixed word belongs: it must be left out, not sent.
  store.upsertV3(record({ id: "v3:bad", ts, kind: "initech" as never, agent: "hooli" as never }));
  store.upsertWork({ id: "w1", sessionId: "sess-initech-1", repo: "acme-payments", ts, summary: PROMPT, files: ["src/pricing.ts", "clients/hooli/contract.ts"], added: 400, removed: 20, created: 1, label: "edit", p: 0.7, threshold: 0.6, live: false, reason: "Hooli" });
  appendRecord(env.personifyDir, { ts, type: "ask_or_proceed", tool: "Bash", what: "Bash: git push", p: 0.91, threshold: 0.8, outcome: "accepted", live: false, mode: "default", repo: "acme-payments" });
  appendRecord(env.personifyDir, { ts, type: "scope", tool: "mcp__initech__lookup", what: "mcp__initech__lookup acme", p: 0.4, threshold: 0.8, outcome: "rejected", live: false, mode: "default", repo: "acme-payments" });
  appendRecord(env.personifyDir, { ts, type: "scope", tool: "Edit", what: "Edit: initech.ts", p: 0.4, threshold: 0.8, outcome: "rejected", live: false, mode: "default" });
  return store;
}

export interface Fake {
  url: string;
  /** Request bodies, decompressed. */
  got: { path: string; body: string; headers: IncomingMessage["headers"] }[];
  status: number;
  close(): Promise<void>;
}

export async function fakeEndpoint(): Promise<Fake> {
  const fake = { got: [], status: 200 } as unknown as Fake;
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    fake.got.push({ path: req.url ?? "", body: (req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw).toString("utf8"), headers: req.headers });
    res.writeHead(fake.status);
    res.end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  fake.url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/ingest`;
  fake.close = () => new Promise((r) => (server.closeAllConnections(), server.close(() => r())));
  return fake;
}
