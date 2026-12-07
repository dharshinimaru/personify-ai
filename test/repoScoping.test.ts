import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Decision } from "../src/shared/schema.js";
import { openStore, type Store } from "../src/daemon/store.js";
import { configureEngine, handle } from "../src/engine/index.js";
import { renderContext } from "../src/engine/contextKeeper.js";
import { repoFromCwd, stacksMentioned } from "../src/engine/repoScope.js";
import { ev, rule } from "./helpers/engineFixtures.js";

let dir: string;
let twin: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scope-"));
  twin = join(dir, "DemoApp");
  mkdirSync(join(twin, ".git"), { recursive: true });
  mkdirSync(join(twin, "Sources", "App"), { recursive: true });
  writeFileSync(join(twin, "Package.swift"), "");
  store = openStore(":memory:");
  configureEngine({ store });
});
afterEach(() => {
  configureEngine(undefined);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const src = (id: string, repo: string): Decision => ({
  id,
  userId: "u",
  timestamp: "2026-01-01T00:00:00Z",
  source: "history",
  type: "ask_or_proceed",
  context: { repo, stack: [], phase: "unknown" },
  options: [],
  outcome: { status: "kept" },
});

function seed() {
  store.upsertDecision(src("p1", "other-project"));
  store.upsertDecision(src("p2", "other-project"));
  store.upsertDecision(src("t1", "DemoApp"));
  const rules = [
    rule("generic", { decisionType: "ask_or_proceed", text: "Ask before staging with git add", decisionType: "ask_or_proceed" }),
    rule("mine", { decisionType: "ask_or_proceed", text: "Run the simulator tests", scope: { kind: "repo", repo: "DemoApp" } }),
    rule("other-scope", { decisionType: "ask_or_proceed", text: "Proceed on read-only commands", scope: { kind: "repo", repo: "other-project" } }),
    rule("names-other", { decisionType: "ask_or_proceed", text: "In other-project, redirect scripted Bash actions", sourceDecisionIds: [] }),
    rule("npm", { decisionType: "ask_or_proceed", text: "Use npm commands (npm test, npm run) for scripts" }),
    rule("one-repo-habit", { decisionType: "ask_or_proceed", text: "Check before creating pull requests", sourceDecisionIds: ["p1", "p2"] }),
    rule("mixed-sources", { decisionType: "ask_or_proceed", text: "Prefer small diffs", sourceDecisionIds: ["p1", "t1"] }),
    rule("unresolvable", { decisionType: "ask_or_proceed", text: "Keep summaries short", sourceDecisionIds: ["gone"] }),
  ];
  for (const r of rules) store.upsertRule(r);
}

describe("repo scoping of injected rules", () => {
  it("injects only global rules that fit this repo plus rules scoped to it", () => {
    seed();
    const out = renderContext(store, "s1", "DemoApp", twin);
    for (const keep of ["Ask before staging", "Run the simulator tests", "Prefer small diffs", "Keep summaries short"]) expect(out).toContain(keep);
    for (const drop of ["Proceed on read-only commands", "In other-project", "npm commands", "pull requests"]) expect(out).not.toContain(drop);
  });

  it("injects the npm rule in a node repo", () => {
    seed();
    const node = join(dir, "web");
    mkdirSync(join(node, ".git"), { recursive: true });
    writeFileSync(join(node, "package.json"), "{}");
    expect(renderContext(store, "s1", "web", node)).toContain("npm commands");
  });

  it("handle() resolves repo from cwd → git root (subdirectory of DemoApp is DemoApp)", async () => {
    seed();
    const cwd = join(twin, "Sources", "App");
    const a = await handle(ev("session_start", { cwd, repo: "App", source: "startup" }), {});
    expect(a.action).toBe("inject");
    if (a.action !== "inject") return;
    expect(a.context).toContain("Run the simulator tests"); // DemoApp-scoped rule matched via git root
    expect(a.context).not.toContain("other-project");
    expect(a.context).not.toContain("npm commands");
  });

  it("repoFromCwd", () => {
    expect(repoFromCwd(join(twin, "Sources", "App"))).toEqual({ repo: "DemoApp", root: twin });
    const plain = join(dir, "plain");
    mkdirSync(plain);
    expect(repoFromCwd(plain, "x")).toEqual({ repo: basename(plain) });
    expect(repoFromCwd(undefined, "fb")).toEqual({ repo: "fb" });
    expect(stacksMentioned("use npm and docker")).toEqual(["node", "docker"]);
  });
});
