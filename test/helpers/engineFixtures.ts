import type { AgentEvent, Rule } from "../../src/shared/schema.js";

export const ev = (kind: AgentEvent["kind"], extra: Partial<AgentEvent> = {}): AgentEvent => ({
  id: `e_${Math.random().toString(36).slice(2)}`,
  agent: "claude_code",
  kind,
  sessionId: "s1",
  timestamp: "2026-03-01T00:00:00.000Z",
  cwd: "/work/app",
  repo: "app",
  ...extra,
});

export const rule = (id: string, extra: Partial<Rule> = {}): Rule => ({
  id,
  text: `rule ${id}`,
  decisionType: "done_ness",
  scope: { kind: "global" },
  timesSeen: 2,
  strength: "weak",
  lastSeen: "2026-03-01T00:00:00.000Z",
  sourceDecisionIds: [],
  confirmedByUser: false,
  active: true,
  ...extra,
});
