import { afterEach, describe, expect, it } from "vitest";
import { scriptedPrompter } from "../../src/cli/io.js";
import { redlinesCommand } from "../../src/cli/redlinesCmd.js";
import { buildSettings } from "../../src/cli/init.js";
import { CREDENTIAL_LINE } from "../../src/cli/redlines.js";
import { openStore } from "../../src/daemon/store.js";
import type { RedLine } from "../../src/shared/schema.js";
import { tempHome } from "./helpers.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

function seed(redLines: RedLine[] = []): void {
  const store = openStore(t.env.dbPath);
  store.saveSettings(buildSettings(undefined, redLines, []));
  store.close();
}
const saved = (): RedLine[] => {
  const store = openStore(t.env.dbPath);
  const r = store.getSettings("local")!.redLines;
  store.close();
  return r;
};

describe("personify redlines", () => {
  it("tells you to run init when nothing is set up", async () => {
    t = tempHome();
    const io = scriptedPrompter([]);
    expect((await redlinesCommand(t.env, io)).code).toBe(1);
    expect(io.out.join("\n")).toMatch(/personify init/);
  });

  it("shows the current red lines and changes nothing on Enter", async () => {
    t = tempHome();
    seed([{ kind: "action", action: "force_push" }]);
    const io = scriptedPrompter([""]);
    expect((await redlinesCommand(t.env, io)).code).toBe(0);
    expect(io.out.join("\n")).toContain("Credentials (always) · Force push");
    expect(saved()).toEqual([CREDENTIAL_LINE, { kind: "action", action: "force_push" }]);
  });

  it("changes red lines with the init words, including custom paths", async () => {
    t = tempHome();
    seed([{ kind: "action", action: "force_push" }]);
    const io = scriptedPrompter(["add deleting files, remove force push", "add path infra/**", ""]);
    await redlinesCommand(t.env, io);
    expect(saved()).toEqual([CREDENTIAL_LINE, { kind: "action", action: "delete_files" }, { kind: "path", glob: "infra/**" }]);
    expect(io.out.join("\n")).toMatch(/Saved/);
  });

  it("can remove everything except the locked credential line", async () => {
    t = tempHome();
    seed([{ kind: "action", action: "delete_files" }, { kind: "path", glob: "x/**" }]);
    await redlinesCommand(t.env, scriptedPrompter(["remove deleting files, remove path x/**", ""]));
    expect(saved()).toEqual([CREDENTIAL_LINE]);
  });

  it("keeps the other settings", async () => {
    t = tempHome();
    seed();
    await redlinesCommand(t.env, scriptedPrompter(["add force push", ""]));
    const store = openStore(t.env.dbPath);
    expect(store.getSettings("local")).toMatchObject({ confidenceThreshold: 0.9, preferAskOverGuess: true });
    store.close();
  });
});
