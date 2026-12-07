/**
 * Cloud model names, for OFFLINE BENCHMARK code only. Nothing the daemon or the CLI loads may import
 * this file (test/noCloudLlm.test.ts walks the import graph and fails if it does).
 */
export const MODELS = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5" } as const;
