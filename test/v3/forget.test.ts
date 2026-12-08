import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { forgetRepo } from "../../src/cli/forget.js";
import { scriptedPrompter } from "../../src/cli/io.js";
import { openStore } from "../../src/daemon/store.js";
import { summaryDir, summaryFile } from "../../src/v3/log.js";
import { tempHome } from "../cli/helpers.js";

describe("forget --repo", () => {
  it("removes that repo's logged calls and session summaries, and no one else's", async () => {
    const t = tempHome();
    try {
      const store = openStore(t.env.dbPath);
      for (const [id, repo] of [["a", "app"], ["b", "other"]] as const) {
        store.upsertV3({ id, kind: "git", repo, sessionId: `s-${id}`, ts: "2026-01-01T00:00:00Z", context: "ran: git commit", features: {}, options: ["proceed", "check"], source: "live", weight: 2 });
      }
      store.close();
      mkdirSync(summaryDir(t.env.personifyDir), { recursive: true });
      for (const id of ["s-a", "s-b"]) writeFileSync(summaryFile(t.env.personifyDir, id), "x");
      const r = await forgetRepo(t.env, scriptedPrompter([]), "app", { yes: true });
      expect(r.deleted).toBe(true);
      const after = openStore(t.env.dbPath);
      expect(after.listV3().map((x) => x.id)).toEqual(["b"]);
      after.close();
      expect(existsSync(summaryFile(t.env.personifyDir, "s-a"))).toBe(false);
      expect(existsSync(summaryFile(t.env.personifyDir, "s-b"))).toBe(true);
    } finally {
      t.cleanup();
    }
  });
});
