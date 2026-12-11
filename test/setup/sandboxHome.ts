/**
 * Runs before every test file. Code that falls back to the default data folder (an engine nobody gave a
 * store) must land in a throwaway home, never in the developer's real one.
 */
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "pfy-test-home-")));
delete process.env.PERSONIFY_HOME;
// Sharing tests set these themselves; nothing in the suite may reach a real address.
delete process.env.CI;
delete process.env.DO_NOT_TRACK;
delete process.env.PERSONIFY_NO_SHARE;
process.env.PERSONIFY_SHARE_URL = "http://127.0.0.1:9/api/ingest";
