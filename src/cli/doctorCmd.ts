/** `personify doctor`: is it working? One ✓ or ✗ per thing, each ✗ with the command that fixes it. */
import { existsSync } from "node:fs";
import { AGENT_NAMES } from "../daemon/agents.js";
import { statusState } from "../daemon/install/statusLine.js";
import { openSnapshotStore } from "../daemon/store.js";
import { probeLocalLlm, type LocalStatus } from "../engine/localLlm.js";
import type { AgentName } from "../shared/schema.js";
import { ago } from "../ui/ago.js";
import { CONNECTED_KEY } from "../ui/home.js";
import { lastSeen } from "../ui/visible.js";
import { onPath } from "./connect.js";
import { realDaemon, type DaemonControl } from "./daemonControl.js";
import type { CliEnv } from "./env.js";
import { hooksInstalled } from "./hooksState.js";
import { sharingLine } from "./shareCmd.js";

export interface DoctorDeps {
  daemon?: DaemonControl;
  probe?: () => Promise<LocalStatus>;
  now?: () => Date;
  pathVar?: string;
}

interface Check {
  ok: boolean;
  what: string;
  fix?: string;
}

const present = (env: CliEnv): AgentName[] =>
  ([["claude_code", env.claudeDir], ["cursor", env.cursorDir], ["codex", env.codexDir]] as const).filter(([, dir]) => existsSync(dir)).map(([a]) => a);

export async function doctorCommand(env: CliEnv, deps: DoctorDeps = {}): Promise<{ lines: string[]; code: number }> {
  const now = deps.now?.() ?? new Date();
  const checks: Check[] = [];
  const hooks = hooksInstalled(env);
  let chosen: AgentName[] | undefined;
  let seen: ReturnType<typeof lastSeen>;
  if (existsSync(env.dbPath)) {
    const store = openSnapshotStore(env.dbPath);
    try {
      const v = store.getKv(CONNECTED_KEY);
      chosen = v ? (JSON.parse(v) as AgentName[]) : undefined;
      seen = lastSeen(store);
    } finally {
      store.close();
    }
  }
  // Every agent you connected or have here.
  const agents = [...new Set([...(chosen ?? []), ...present(env)])];
  if (!agents.length) checks.push({ ok: false, what: "No Claude Code, Cursor or Codex found", fix: "personify init" });
  for (const a of agents) checks.push(hooks[a] ? { ok: true, what: `${AGENT_NAMES[a]} is connected` } : { ok: false, what: `${AGENT_NAMES[a]} is not connected`, fix: "personify init" });
  checks.push(onPath("personify-hook", deps.pathVar) ? { ok: true, what: "Your agents can find Personify" } : { ok: false, what: "Your agents can't find Personify on your PATH", fix: 'export PATH="$(npm prefix -g)/bin:$PATH"' });
  const up = await (deps.daemon ?? realDaemon).isUp(env);
  checks.push(up ? { ok: true, what: "The background service is running and answering" } : { ok: false, what: "The background service is not answering", fix: "personify init" });
  const model = await (deps.probe ?? (() => probeLocalLlm({ dir: env.personifyDir })))().catch(() => undefined);
  checks.push(model?.kind === "ready" ? { ok: true, what: "The local model answers" } : { ok: false, what: "The local model isn't answering", fix: "personify dev model" });
  if (agents.includes("claude_code")) {
    let state: "none" | "ours" | "theirs" = "none";
    try {
      state = statusState(env.claudeSettingsPath);
    } catch {
      state = "none";
    }
    checks.push(state === "ours" ? { ok: true, what: "The status line in Claude Code is set" } : { ok: false, what: "The status line in Claude Code is not set (optional)", fix: "personify statusline add" });
  }
  const recent = seen && now.getTime() - Date.parse(seen.at) < 86_400_000;
  const when = seen ? `${ago(seen.at, now)} · ${AGENT_NAMES[seen.agent]}${seen.repo ? ` · ${seen.repo}` : ""}` : "never";
  checks.push(recent ? { ok: true, what: `Last call: ${when}` } : { ok: false, what: `Last call: ${when}`, fix: "start a new agent session, then run personify doctor" });
  const bad = checks.filter((c) => !c.ok).length;
  return {
    lines: [...checks.flatMap((c) => (c.ok ? [`✓ ${c.what}`] : [`✗ ${c.what}`, `    Fix: ${c.fix}`])), sharingLine(env), "", bad ? `${bad} to fix.` : "Everything is working."],
    code: bad ? 1 : 0,
  };
}
