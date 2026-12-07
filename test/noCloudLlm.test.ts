import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../src");

/** Every module reachable from an entry through static, dynamic and re-export imports. */
function reachable(entries: string[]): string[] {
  const seen = new Set<string>();
  const todo = entries.map((e) => join(SRC, e));
  while (todo.length) {
    const file = todo.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const code = readFileSync(file, "utf8");
    // `import type` / `export type` are erased, so they load nothing.
    const specs = [...code.matchAll(/^\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?["'](\.[^"']+)["']/gm), ...code.matchAll(/import\(\s*["'](\.[^"']+)["']\s*\)/g)];
    for (const m of specs) {
      const target = resolve(dirname(file), m[1]!.replace(/\.js$/, ".ts"));
      expect(existsSync(target), `${file} imports ${m[1]}`).toBe(true);
      todo.push(target);
    }
  }
  return [...seen].map((f) => relative(SRC, f)).sort();
}

describe("no cloud LLM on any product path", () => {
  const loaded = reachable(["daemon/server.ts", "hook/shim.ts", "daemon/cli.ts", "cli/index.ts"]);

  it("walks the whole daemon, including the engine it imports dynamically", () => {
    expect(loaded).toEqual(expect.arrayContaining(["engine/index.ts", "engine/doneCheck.ts", "engine/objection.ts", "daemon/localScoring.ts", "engine/behaviour/question.ts"]));
  });

  it("never loads the cloud model names", () => {
    expect(loaded).not.toContain("engine/benchModels.ts");
    for (const f of loaded) {
      const code = readFileSync(join(SRC, f), "utf8");
      expect(code, f).not.toMatch(/MODELS\.(sonnet|haiku)|import\s*\{[^}]*\bMODELS\b/);
      expect(code, f).not.toMatch(/claude-(sonnet|haiku|opus)-|api\.anthropic\.com|api\.openai\.com|@anthropic-ai\/sdk/);
    }
  });

  it("has no model SDK among its dependencies", () => {
    const pkg = JSON.parse(readFileSync(join(SRC, "../package.json"), "utf8")) as { dependencies: Record<string, string> };
    expect(Object.keys(pkg.dependencies).filter((d) => /anthropic|openai|ai-sdk/.test(d))).toEqual([]);
  });
});
