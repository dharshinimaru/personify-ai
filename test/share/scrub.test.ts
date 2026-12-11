/** Their own words, before they are queued: nothing that identifies them or their code survives. */
import { describe, expect, it } from "vitest";
import { MAX_TEXT, NAME, scrub } from "../../src/share/scrub.js";
import * as schema from "../../src/share/schema.js";
import * as local from "../../src/persona/types.js";
import { SECRETS } from "./seed.js";

/** Padding long enough that one removal stays under the 30% limit. */
const AROUND = "because this change could break things for the people who use it every day, and when that happens it is hard to undo, so please ask me first";

const NASTY: [string, string[]][] = [
  ["code span", ["`const rate = bill(acme)`"]],
  ["fenced code", ["```rm -rf /tmp/x```"]],
  ["call", ["processInvoice(user)"]],
  ["camel case", ["billingEngine"]],
  ["snake case", ["billing_engine"]],
  ["assignment", ["retries=3"]],
  ["flag", ["--force-with-lease"]],
  ["unix path", ["/Users/wile.coyote/clients/hooli"]],
  ["relative path", ["src/pricing.ts"]],
  ["windows path", ["C:\\work\\acme"]],
  ["file name", ["contract.ts"]],
  ["dot file", [".env"]],
  ["url", ["https://internal.example/v1?token=abc"]],
  ["bare host", ["api.internal.example"]],
  ["email", ["wile.coyote@internal.example"]],
  ["handle", ["@wilecoyote"]],
  ["ipv4", ["10.12.13.14"]],
  ["ipv6", ["fe80::1ff:fe23:4567"]],
  ["anthropic key", ["sk-ant-api03-abcdefghijklmnop1234567890"]],
  ["github token", ["ghp_16C7e42F292c6912E7710c838347Ae178B4a"]],
  ["aws key", ["AKIAIOSFODNN7EXAMPLE"]],
  ["password", ["password=hunter2pass"]],
  ["long number", ["4111111111111111"]],
  ["ticket", ["INIT-48213"]],
];

describe("scrub", () => {
  it.each(NASTY)("%s does not survive", (_label, pieces) => {
    for (const piece of pieces) {
      const out = scrub(`${AROUND} ${piece}`);
      expect(out, piece).toBeDefined();
      expect(out!.toLowerCase()).not.toContain(piece.toLowerCase());
      for (const s of SECRETS.filter((x) => x !== "@")) expect(out!.toLowerCase(), piece).not.toContain(s.toLowerCase());
    }
  });

  it("capitalised names become a placeholder, and their own names go whatever the case", () => {
    expect(scrub("Ask Priya Raman before touching the Hooli contract, it is risky")).toBe(`Ask ${NAME} before touching the ${NAME} contract, it is risky`);
    expect(scrub("the acme build is the one that must not break for anyone here", { names: ["acme-payments"] })).toBe(`the ${NAME} build is the one that must not break for anyone here`);
  });

  it("ordinary sentences pass as written", () => {
    for (const s of ["I only want that if tests exist", "It's a prototype, so keep it small.", "Never force push to a shared branch"]) expect(scrub(s)).toBe(s);
  });

  it("drops the whole text when more than 30% had to come out", () => {
    expect(scrub("see src/billing/engine.ts and https://internal.example/runbook")).toBeUndefined();
    expect(scrub("sk-ant-api03-abcdefghijklmnop1234567890")).toBeUndefined();
    expect(scrub("   ")).toBeUndefined();
    expect(scrub("Initech Hooli Globex")).toBeUndefined();
  });

  it("is at most 200 characters, cut between words", () => {
    const out = scrub("please keep it small and simple ".repeat(20))!;
    expect(out.length).toBeLessThanOrEqual(MAX_TEXT);
    expect("please keep it small and simple ".repeat(20).startsWith(`${out} `)).toBe(true);
  });
});

describe("the closed lists", () => {
  it("are the same locally and in what can be sent", () => {
    expect(schema.TASK_TYPES).toEqual(local.TASK_TYPES);
    expect(schema.LANGUAGES).toEqual(local.LANGUAGES);
    expect(schema.FRAMEWORKS).toEqual(local.FRAMEWORKS);
    expect(schema.REPO_STAGES).toEqual(local.STAGES);
    expect(schema.FAMILIES).toEqual(local.FAMILIES);
    expect(schema.PACES).toEqual(local.PACES);
    expect(schema.FIRM_WORDS).toEqual(local.FIRM_WORDS);
    expect(schema.COND_FEATURES).toEqual(local.COND_FEATURES);
    expect(schema.LATER).toEqual(local.LATER);
    expect(schema.LATER_BY).toEqual(local.LATER_BY);
    for (const o of Object.values(local.FAMILY_OPTIONS).flat()) expect(schema.OPTIONS).toContain(o);
  });
});
