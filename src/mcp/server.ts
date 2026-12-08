/**
 * `personify mcp`: a stdio MCP server with one tool, `judge`. JSON-RPC 2.0, one message per line.
 * stdout carries only protocol messages. Local and read-only: each call reads a copy of the database.
 */
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { DECISION_KINDS } from "../v3/taxonomy.js";
import { BadInput, type JudgeInput, type Judgement } from "./judge.js";

export const PROTOCOL_VERSION = "2025-06-18";

export const JUDGE_TOOL = {
  name: "judge",
  description:
    "Ask what this developer would do, from their own history, whenever you are choosing between options. Pass exactly one of: " +
    "kind with situation (any decision: " + DECISION_KINDS.join(", ") + "); command (a shell command you want to run); diff_summary with paths (a change you made); question with options " +
    "(something you were going to ask them); done_summary (your claim that the task is finished); risk (a risky action you are about to take); approach (the approach or wider scope you are choosing). Verdict: " +
    "act = go ahead; ask = ask them as you normally would; hold = don't do it without them, or fix it first.",
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: [...DECISION_KINDS], description: "The kind of decision you are making" },
      situation: { type: "string", description: "With kind: what you are about to choose, in a sentence (no code)" },
      command: { type: "string", description: "A shell command you want to run" },
      diff_summary: { type: "string", description: "One or two sentences on what you changed (no code)" },
      paths: { type: "array", items: { type: "string" }, description: "Files the change touches" },
      question: { type: "string", description: "A question you would ask them" },
      options: { type: "array", items: { type: "string" }, description: "The answers you would offer" },
      done_summary: { type: "string", description: "What you say you finished" },
      risk: { type: "string", description: "A risky action you are about to take, in a sentence (no code)" },
      approach: { type: "string", description: "The approach you are choosing, or the scope you are widening to, in a sentence (no code)" },
      repo: { type: "string", description: "Repo name or checkout path. Default: where the server runs" },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
} as const;

type Id = string | number | null;
interface Message {
  jsonrpc?: string;
  id?: Id;
  method?: string;
  params?: Record<string, unknown>;
}

export type Judge = (input: JudgeInput) => Promise<Judgement>;

/** The reply to one message, or null for notifications. */
export async function handleMessage(msg: Message, judge: Judge, version = "0"): Promise<object | null> {
  if (msg.id === undefined) return null;
  const ok = (result: unknown): object => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code: number, message: string): object => ({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return ok({ protocolVersion: typeof asked === "string" ? asked : PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "personify", version } });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: [JUDGE_TOOL] });
    case "tools/call": {
      if (msg.params?.name !== JUDGE_TOOL.name) return fail(-32602, "unknown tool");
      try {
        const out = await judge((msg.params.arguments ?? {}) as JudgeInput);
        return ok({ content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out });
      } catch (err) {
        // A bad request is told how to fix it; anything else says nothing about the data.
        const text = err instanceof BadInput ? err.message : "Personify couldn't answer. Ask them.";
        return ok({ content: [{ type: "text", text }], isError: true });
      }
    }
    default:
      return fail(-32601, "method not found");
  }
}

/** Runs until the client closes stdin; calls are answered in the order they arrive. */
export async function serve(input: Readable, output: Writable, judge: Judge, version?: string): Promise<void> {
  const send = (m: object): void => void output.write(`${JSON.stringify(m)}\n`);
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let msg: Message;
    try {
      msg = JSON.parse(line) as Message;
      if (typeof msg !== "object" || msg === null) throw new Error("not a message");
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      continue;
    }
    const reply = await handleMessage(msg, judge, version);
    if (reply) send(reply);
  }
}
