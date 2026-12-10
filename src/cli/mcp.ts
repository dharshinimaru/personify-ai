export const AGENT_TOOL_FIX = "personify dev agent-tool";

/** init: Claude Code gets the read-only `judge` tool, with one line either way. */
export function addAgentTool(io: Prompter, agents: Partial<Record<AgentName, boolean>>, claude: (args: string[]) => void): void {
  if (!agents.claude_code) return;
  try {
    claude(CLAUDE_MCP_ADD);
    io.print("  ✓ Claude Code can ask what you'd do before it interrupts you (new sessions)");
  } catch {
    io.print(`  ✗ Couldn't give Claude Code the tool that asks what you'd do. Run: ${AGENT_TOOL_FIX}`);
  }
}

/** `personify mcp [--agent claude_code|cursor|codex]`: serve `judge` over stdio. */
import { existsSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { AGENTS } from "../daemon/agents.js";
import { OllamaScoringEngine, type ScoringEngine } from "../daemon/localScoring.js";
import { openSnapshotStore } from "../daemon/store.js";
import type { LlmClient } from "../engine/llm.js";
import { createLocalLlm, resolveLocalLlmConfig } from "../engine/localLlm.js";
import { judge } from "../mcp/judge.js";
import { serve } from "../mcp/server.js";
import type { AgentName } from "../shared/schema.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";

export interface McpDeps {
  llm?: LlmClient;
  scoring?: ScoringEngine;
  input?: Readable;
  output?: Writable;
  cwd?: string;
}

export const CLAUDE_MCP_ADD = ["mcp", "add", "--scope", "user", "personify", "--", "personify", "mcp"];

/** How each agent is told about the server, for the ones personify doesn't register itself. */
export const MCP_SNIPPETS = {
  claude_code: ["claude mcp add personify -- personify mcp"],
  cursor: ["add to Cursor's mcp.json:", '{ "mcpServers": { "personify": { "command": "personify", "args": ["mcp", "--agent", "cursor"] } } }'],
  codex: ["add to Codex's config.toml:", "[mcp_servers.personify]", 'command = "personify"', 'args = ["mcp", "--agent", "codex"]'],
};

/**
 * Setup's optional last question: let the agent ask personify what you would do. Default no. Claude
 * Code is registered through its own `claude mcp add`; for Cursor and Codex the lines to add are shown.
 */
export async function offerMcp(io: Prompter, agents: Partial<Record<AgentName, boolean>>, claude: (args: string[]) => void): Promise<void> {
  if (!AGENTS.some((a) => agents[a])) return;
  if (!(await io.confirm("Let your agent ask personify what you'd do before it interrupts you (an MCP tool, read-only)?"))) return;
  if (agents.claude_code) {
    try {
      claude(CLAUDE_MCP_ADD);
      io.print("  Claude Code: added. It applies to new sessions.");
    } catch {
      io.print(`  Claude Code: couldn't add it. Run: claude ${CLAUDE_MCP_ADD.join(" ")}`);
    }
  }
  for (const agent of ["cursor", "codex"] as const) {
    if (!agents[agent]) continue;
    const [first, ...rest] = MCP_SNIPPETS[agent];
    io.print(`  ${agent === "cursor" ? "Cursor" : "Codex"}: ${first}`);
    for (const l of rest) io.print(`    ${l}`);
  }
}

export async function mcpCommand(args: string[], env: CliEnv, deps: McpDeps = {}): Promise<number> {
  const agent = (args.length === 0 ? "claude_code" : args[0] === "--agent" && args.length === 2 ? args[1] : undefined) as AgentName | undefined;
  if (!agent || !AGENTS.includes(agent)) {
    process.stderr.write("usage: personify mcp [--agent claude_code|cursor|codex]\n");
    return 1;
  }
  const llm = deps.llm ?? createLocalLlm(resolveLocalLlmConfig({ dir: env.personifyDir }));
  const scoring = deps.scoring ?? new OllamaScoringEngine(llm);
  await serve(deps.input ?? process.stdin, deps.output ?? process.stdout, async (input) => {
    if (!existsSync(env.dbPath)) return { verdict: "ask", confidence: null, reason: "Personify isn't set up yet (`personify init`).", evidence: [] };
    const store = openSnapshotStore(env.dbPath);
    try {
      return await judge({ store, dir: env.personifyDir, llm, scoring, agent, cwd: deps.cwd ?? process.cwd() }, input);
    } finally {
      store.close();
    }
  });
  return 0;
}
