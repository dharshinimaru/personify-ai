import { homedir, tmpdir, userInfo } from "node:os";
import { realpathSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { personifyHome } from "../src/daemon/store.js";

describe("the test suite's home", () => {
  it("is a throwaway, so no test can reach the real data folder", () => {
    expect(homedir().startsWith(realpathSync(tmpdir()))).toBe(true);
    expect(homedir()).not.toBe(userInfo().homedir);
    expect(personifyHome().startsWith(homedir())).toBe(true);
  });
});
