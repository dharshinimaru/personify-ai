import { defineConfig } from "vitest/config";

// PGlite-backed suites (store, api, pipeline) boot an in-process Postgres per test; under full-suite
// parallelism that can exceed vitest's 10s hook default. Timeouts only: test selection is unchanged.
export default defineConfig({ test: { hookTimeout: 60_000, testTimeout: 30_000, setupFiles: ["test/setup/sandboxHome.ts"] } });
