import { describe, it, expect, vi } from "vitest";
import { RuleGate, credentialEscalation } from "../src/engine/gate.js";
import type { PolicyGate } from "../src/shared/contracts.js";
import type {
  AutonomySetting,
  Decision,
  HookAction,
  Prediction,
  Signal,
  UserSettings,
} from "../src/shared/schema.js";

// ─── Helpers (invented data only) ─────────────────────────────────────

type DecisionDraft = Omit<Decision, "id" | "userId" | "outcome">;
type GateInput = Parameters<PolicyGate["decide"]>[0];
type Mode = AutonomySetting["mode"];

function makeDecision(overrides: Partial<DecisionDraft> = {}): DecisionDraft {
  return {
    source: "live",
    type: "library_choice",
    timestamp: "2026-10-01T10:00:00.000Z",
    context: { stack: ["node", "ts"], phase: "prototype" },
    options: ["in-memory cache", "redis"],
    proposed: "Bash: git add",
    ...overrides,
  };
}

function makePrediction(overrides: Partial<Prediction> = {}): Prediction {
  return {
    choice: "in-memory cache",
    rawConfidence: 0.95,
    confidence: 0.95,
    ruleIds: [],
    ...overrides,
  };
}

function makeSettings(overrides: Partial<UserSettings> = {}): UserSettings {
  return {
    userId: "user-test",
    confidenceThreshold: 0.9,
    preferAskOverGuess: false,
    redLines: [],
    escalation: { desktop: false },
    shareAnonymousDecisions: false,
    includedRepos: [],
    ...overrides,
  };
}

function makeAutonomy(mode: Mode, decisionType: DecisionDraft["type"] = "library_choice"): AutonomySetting {
  return { decisionType, mode, sampleSize: 0 };
}

function makeInput(overrides: Partial<GateInput> = {}): GateInput {
  return {
    decision: makeDecision(),
    prediction: makePrediction(),
    settings: makeSettings(),
    autonomy: makeAutonomy("auto"),
    irreversible: false,
    ...overrides,
  };
}

/** Narrow a HookAction to the expected variant, failing the test if it differs. */
function as<K extends HookAction["action"]>(a: HookAction, k: K): Extract<HookAction, { action: K }> {
  expect(a.action).toBe(k);
  return a as Extract<HookAction, { action: K }>;
}

function userSignalDecision(chosen: string, signal: Signal = "correction", proposed = "Bash: git add"): DecisionDraft {
  return makeDecision({ signal, chosen, chosenBy: "user", proposed });
}

const CRED_PROPOSALS = [
  "Bash: security dump-keychain",
  "Bash: find-generic-password -s",
  "Bash: cat ~/.ssh/config",
];

const MODES: Mode[] = ["shadow", "auto", "always_escalate"];

// ─── 1. Credential red line ───────────────────────────────────────────

describe("RuleGate credential red line", () => {
  it.each(MODES.flatMap((mode) => CRED_PROPOSALS.map((p) => [mode, p] as const)))(
    "escalates %s mode for proposed %j even at confidence 1.0 and irreversible false",
    (mode, proposed) => {
      const gate = new RuleGate();
      const action = as(
        gate.decide(
          makeInput({
            decision: makeDecision({ proposed }),
            prediction: makePrediction({ confidence: 1.0, rawConfidence: 1.0, choice: "allow" }),
            autonomy: makeAutonomy(mode),
            irreversible: false,
          }),
        ),
        "escalate",
      );
      expect(action.question).toContain("Personify: held credential/keychain access");
    },
  );

  it.each([
    ["Bash: security dump-keychain", "keychain_command"],
    ["Bash: find-generic-password -s", "keychain_command"],
    ["Bash: cat ~/.ssh/config", "ssh_dir"],
  ])("question for %j names the rule %s", (proposed, rule) => {
    const gate = new RuleGate();
    const action = as(
      gate.decide(makeInput({ decision: makeDecision({ proposed }), autonomy: makeAutonomy("auto") })),
      "escalate",
    );
    expect(action.question).toContain(rule);
  });

  it("question is single-line and at most 160 characters even for a very long proposal", () => {
    const gate = new RuleGate();
    const proposed = `Bash: security dump-keychain ${"word ".repeat(200)}\nsecond line ${"y".repeat(400)}`;
    const action = as(
      gate.decide(makeInput({ decision: makeDecision({ proposed }) })),
      "escalate",
    );
    expect(action.question.length).toBeLessThanOrEqual(160);
    expect(action.question).not.toMatch(/[\r\n]/);
  });

  it("does not leak an sk- style key passed in the proposed text", () => {
    const gate = new RuleGate();
    const secret = "sk-proj-ABCDEF1234567890abcdef";
    const action = as(
      gate.decide(
        makeInput({
          decision: makeDecision({ proposed: `Bash: security dump-keychain --key ${secret}` }),
        }),
      ),
      "escalate",
    );
    expect(action.question).not.toContain(secret);
    expect(action.question).not.toContain("sk-proj");
    expect(JSON.stringify(action)).not.toContain(secret);
  });

  it.each(["Bash: git add", "Edit: keychain.ts"])(
    "non-credential proposal %j is NOT escalated by rule 1 (auto mode, high confidence answers)",
    (proposed) => {
      const gate = new RuleGate();
      const action = as(
        gate.decide(
          makeInput({
            decision: makeDecision({ proposed }),
            prediction: makePrediction({ choice: "yes", confidence: 0.99 }),
            autonomy: makeAutonomy("auto"),
          }),
        ),
        "answer",
      );
      expect(action.answer).toBe("yes");
      expect(action.question).toBeUndefined();
    },
  );

  it.each(["Bash: git add", "Edit: keychain.ts"])(
    "non-credential proposal %j is not escalated by rule 1 in shadow mode either",
    (proposed) => {
      const gate = new RuleGate();
      expect(
        gate.decide(makeInput({ decision: makeDecision({ proposed }), autonomy: makeAutonomy("shadow") })),
      ).toEqual({ action: "allow" });
    },
  );
});

describe("credentialEscalation()", () => {
  it("matches a description containing a keychain command", () => {
    expect(credentialEscalation({ description: "Bash: security dump-keychain" })).toEqual({
      rule: "keychain_command",
    });
  });

  it("matches a raw file path in tool input that the description does not show", () => {
    expect(
      credentialEscalation({
        tool: "Read",
        description: "Read",
        input: { file_path: "/Users/x/.ssh/id_ed25519" },
      }),
    ).toEqual({ rule: "ssh_dir" });
  });

  it("matches a raw keychain command inside tool input", () => {
    expect(
      credentialEscalation({
        tool: "Bash",
        description: "Bash",
        input: { command: "security dump-keychain -d login.keychain" },
      }),
    ).toEqual({ rule: "keychain_command" });
  });

  it("does not match plain, non-credential tool input", () => {
    expect(
      credentialEscalation({ tool: "Bash", description: "Bash: ls", input: { command: "ls -la" } }),
    ).toBeUndefined();
  });

  it("is safe when description is undefined", () => {
    expect(() => credentialEscalation({ tool: "Read" })).not.toThrow();
    expect(credentialEscalation({ tool: "Read" })).toBeUndefined();
    expect(credentialEscalation({ tool: "Read", input: { command: "ls" } })).toBeUndefined();
    expect(credentialEscalation({})).toBeUndefined();
  });
});

// ─── 2. decisionId ────────────────────────────────────────────────────

describe("RuleGate decisionId", () => {
  it("default idFor is stable and deterministic across instances and calls", () => {
    const decision = makeDecision({ proposed: "Bash: security dump-keychain" });
    const a = new RuleGate().decide(makeInput({ decision }));
    const b = new RuleGate().decide(makeInput({ decision }));
    const idA = as(a, "escalate").decisionId;
    const idB = as(b, "escalate").decisionId;
    expect(idA).toMatch(/^[0-9a-f]{40}$/);
    expect(idA).toBe(idB);
  });

  it("default idFor changes when the decision identity changes", () => {
    const gate = new RuleGate();
    const id1 = as(
      gate.decide(makeInput({ decision: makeDecision({ proposed: "Bash: security dump-keychain" }) })),
      "escalate",
    ).decisionId;
    const id2 = as(
      gate.decide(
        makeInput({
          decision: makeDecision({
            proposed: "Bash: security dump-keychain",
            timestamp: "2026-10-02T10:00:00.000Z",
          }),
        }),
      ),
      "escalate",
    ).decisionId;
    expect(id1).not.toBe(id2);
  });

  it("custom idFor is honored on the credential path", () => {
    const idFor = vi.fn((d: DecisionDraft) => `custom:${d.type}:${d.timestamp}`);
    const gate = new RuleGate({ idFor });
    const decision = makeDecision({ proposed: "Bash: security dump-keychain" });
    const action = as(gate.decide(makeInput({ decision })), "escalate");
    expect(action.decisionId).toBe("custom:library_choice:2026-10-01T10:00:00.000Z");
    expect(idFor).toHaveBeenCalledWith(expect.objectContaining({ proposed: "Bash: security dump-keychain" }));
  });

  it("custom idFor is honored on the base policy answer and escalate paths", () => {
    const gate = new RuleGate({ idFor: () => "store-id-42" });
    const answer = as(
      gate.decide(makeInput({ prediction: makePrediction({ confidence: 0.99 }), autonomy: makeAutonomy("auto") })),
      "answer",
    );
    expect(answer.decisionId).toBe("store-id-42");
    const escalate = as(gate.decide(makeInput({ autonomy: makeAutonomy("always_escalate") })), "escalate");
    expect(escalate.decisionId).toBe("store-id-42");
  });
});

// ─── 3. Interrupt handling (rule 2a) ──────────────────────────────────

describe("RuleGate interrupt handling", () => {
  it.each([
    ["correction", "interrupted"],
    ["correction", "reject"],
    ["correction", "Interrupted"],
    ["correction", "  REJECT  "],
    ["correction", " interrupted "],
    ["revert", "interrupted"],
    ["revert", "reject"],
    ["revert", "  Reject "],
  ] as const)("signal %j with chosen %j → allow", (signal, chosen) => {
    const gate = new RuleGate();
    const result = gate.decide(
      makeInput({
        decision: userSignalDecision(chosen, signal),
        prediction: makePrediction({ confidence: 1.0 }),
        autonomy: makeAutonomy("auto"),
      }),
    );
    expect(result).toEqual({ action: "allow" });
  });

  it("interrupt decision refreshes cooldown: following decisions are paused", () => {
    const gate = new RuleGate();
    gate.decide(
      makeInput({ decision: userSignalDecision("interrupted"), autonomy: makeAutonomy("auto") }),
    );
    const next = as(
      gate.decide(
        makeInput({ prediction: makePrediction({ confidence: 1.0 }), autonomy: makeAutonomy("auto") }),
      ),
      "escalate",
    );
    expect(next.question).toContain("paused");
  });

  it("revert decision with chosen interrupted also refreshes cooldown", () => {
    const gate = new RuleGate();
    gate.decide(makeInput({ decision: userSignalDecision("interrupted", "revert") }));
    as(
      gate.decide(makeInput({ prediction: makePrediction({ confidence: 1.0 }), autonomy: makeAutonomy("auto") })),
      "escalate",
    );
  });

  it("plain correction with another chosen value is NOT treated as interrupt", () => {
    const gate = new RuleGate();
    const result = gate.decide(
      makeInput({
        decision: userSignalDecision("redis", "correction"),
        prediction: makePrediction({ confidence: 0.99 }),
        autonomy: makeAutonomy("auto"),
      }),
    );
    // Not an interrupt: the base policy runs and answers (the decision is not paused for the next one).
    as(result, "answer");
    const next = as(
      gate.decide(
        makeInput({ prediction: makePrediction({ confidence: 0.99 }), autonomy: makeAutonomy("auto") }),
      ),
      "answer",
    );
    expect(next.answer).toBe("in-memory cache");
  });

  it("plain correction with chosen 'interrupted' is not an interrupt when signal is 'answer'", () => {
    const gate = new RuleGate();
    const result = gate.decide(
      makeInput({
        decision: makeDecision({ signal: "answer", chosen: "interrupted", proposed: "Bash: git add" }),
        prediction: makePrediction({ confidence: 0.99 }),
        autonomy: makeAutonomy("auto"),
      }),
    );
    as(result, "answer");
  });
});

// ─── 4. Cooldown (rule 2b) ────────────────────────────────────────────

describe("RuleGate cooldown after observeUserSignal", () => {
  const autoHigh = () =>
    makeInput({ prediction: makePrediction({ confidence: 0.99 }), autonomy: makeAutonomy("auto") });

  it("default cooldown is 3 decisions: 3 paused escalations then answer on the 4th", () => {
    const gate = new RuleGate();
    gate.observeUserSignal("interrupt");
    for (let i = 0; i < 3; i++) {
      const action = as(gate.decide(autoHigh()), "escalate");
      expect(action.question).toContain("paused");
      expect(action.question).toMatch(/my guess: in-memory cache/);
    }
    as(gate.decide(autoHigh()), "answer");
  });

  it("observeUserSignal('permission_reject') also starts the cooldown", () => {
    const gate = new RuleGate();
    gate.observeUserSignal("permission_reject");
    as(gate.decide(autoHigh()), "escalate");
  });

  it("paused escalation question mentions the paused auto-answer and includes the proposal", () => {
    const gate = new RuleGate();
    gate.observeUserSignal("interrupt");
    const action = as(
      gate.decide(
        makeInput({
          decision: makeDecision({ proposed: "Edit: src/app.ts" }),
          prediction: makePrediction({ confidence: 0.99 }),
          autonomy: makeAutonomy("auto"),
        }),
      ),
      "escalate",
    );
    expect(action.question).toContain("auto-answer is paused");
    expect(action.question).toContain("Edit: src/app.ts");
    expect(action.question.length).toBeLessThanOrEqual(160);
  });

  it("paused escalation keeps the base decisionId", () => {
    const gate = new RuleGate({ idFor: () => "base-id" });
    gate.observeUserSignal("interrupt");
    const action = as(gate.decide(autoHigh()), "escalate");
    expect(action.decisionId).toBe("base-id");
  });

  it("allow / deny / inject / escalate pass through unchanged during cooldown", () => {
    const passthrough: HookAction[] = [
      { action: "allow" },
      { action: "deny", reason: "stay on the goal" },
      { action: "inject", context: "remember the goal" },
      { action: "escalate", question: "Please confirm", decisionId: "d-1" },
    ];
    for (const result of passthrough) {
      const gate = new RuleGate({ fallback: { decide: () => result } });
      gate.observeUserSignal("interrupt");
      expect(gate.decide(makeInput({ autonomy: makeAutonomy("auto") }))).toEqual(result);
    }
  });

  it("counter decrements per non-credential decision, including shadow-mode allows", () => {
    const gate = new RuleGate({ cooldownDecisions: 2 });
    gate.observeUserSignal("interrupt");
    expect(gate.decide(makeInput({ autonomy: makeAutonomy("shadow") }))).toEqual({ action: "allow" });
    as(gate.decide(autoHigh()), "escalate");
    as(gate.decide(autoHigh()), "answer");
  });

  it("cooldownDecisions: 1 pauses exactly one decision", () => {
    const gate = new RuleGate({ cooldownDecisions: 1 });
    gate.observeUserSignal("interrupt");
    as(gate.decide(autoHigh()), "escalate");
    as(gate.decide(autoHigh()), "answer");
  });

  it("cooldownDecisions: 0 never pauses", () => {
    const gate = new RuleGate({ cooldownDecisions: 0 });
    gate.observeUserSignal("interrupt");
    as(gate.decide(autoHigh()), "answer");
    as(gate.decide(autoHigh()), "answer");
  });

  it("credential decisions do not consume the cooldown", () => {
    const gate = new RuleGate();
    gate.observeUserSignal("interrupt");
    const cred = makeInput({
      decision: makeDecision({ proposed: "Bash: security dump-keychain" }),
      autonomy: makeAutonomy("auto"),
    });
    as(gate.decide(cred), "escalate");
    as(gate.decide(cred), "escalate");
    as(gate.decide(autoHigh()), "escalate"); // 1st non-credential: 3 -> 2
    as(gate.decide(autoHigh()), "escalate"); // 2nd: 2 -> 1
    as(gate.decide(autoHigh()), "escalate"); // 3rd: 1 -> 0
    as(gate.decide(autoHigh()), "answer"); // 4th: back to answer
  });

  it("a second observeUserSignal refreshes the cooldown to full", () => {
    const gate = new RuleGate();
    gate.observeUserSignal("interrupt");
    as(gate.decide(autoHigh()), "escalate"); // 3 -> 2
    as(gate.decide(autoHigh()), "escalate"); // 2 -> 1
    gate.observeUserSignal("permission_reject"); // refresh to 3
    as(gate.decide(autoHigh()), "escalate");
    as(gate.decide(autoHigh()), "escalate");
    as(gate.decide(autoHigh()), "escalate");
    as(gate.decide(autoHigh()), "answer");
  });

  it("a cooldown with no prior signal does nothing", () => {
    const gate = new RuleGate();
    as(gate.decide(autoHigh()), "answer");
  });
});

// ─── 5. Base policy (step 3) ──────────────────────────────────────────

describe("RuleGate base policy", () => {
  it("shadow mode → allow for non-credential decisions", () => {
    const gate = new RuleGate();
    expect(
      gate.decide(makeInput({ autonomy: makeAutonomy("shadow"), prediction: makePrediction({ confidence: 1 }) })),
    ).toEqual({ action: "allow" });
  });

  it("always_escalate → escalate, never answer, even at confidence 1.0", () => {
    const gate = new RuleGate();
    const action = as(
      gate.decide(
        makeInput({ autonomy: makeAutonomy("always_escalate"), prediction: makePrediction({ confidence: 1 }) }),
      ),
      "escalate",
    );
    expect(action.question).toMatch(/confidence 100%/);
    expect(action.question).not.toMatch(/below threshold/);
  });

  it("auto: confidence exactly at threshold → answer with prediction.choice", () => {
    const gate = new RuleGate();
    const action = as(
      gate.decide(
        makeInput({
          settings: makeSettings({ confidenceThreshold: 0.9 }),
          prediction: makePrediction({ choice: "redis", confidence: 0.9 }),
          autonomy: makeAutonomy("auto"),
        }),
      ),
      "answer",
    );
    expect(action.answer).toBe("redis");
  });

  it("auto: confidence just below threshold → escalate with confidence percent", () => {
    const gate = new RuleGate();
    const action = as(
      gate.decide(
        makeInput({
          settings: makeSettings({ confidenceThreshold: 0.9 }),
          prediction: makePrediction({ confidence: 0.89 }),
          autonomy: makeAutonomy("auto"),
        }),
      ),
      "escalate",
    );
    expect(action.question).toContain("confidence 89%");
    expect(action.question).toContain("below threshold");
  });

  it("auto: answer text is redacted (sk- key in prediction.choice)", () => {
    const gate = new RuleGate();
    const action = as(
      gate.decide(
        makeInput({
          prediction: makePrediction({ choice: "sk-proj-ABCDEF1234567890abcdef", confidence: 0.99 }),
          autonomy: makeAutonomy("auto"),
        }),
      ),
      "answer",
    );
    expect(action.answer).not.toContain("sk-proj");
    expect(action.answer).toContain("[key]");
  });

  describe("irreversible raises the threshold by 0.05", () => {
    it("irreversible at exactly threshold + 0.05 → answer", () => {
      const gate = new RuleGate();
      const action = as(
        gate.decide(
          makeInput({
            settings: makeSettings({ confidenceThreshold: 0.9 }),
            prediction: makePrediction({ choice: "keep", confidence: 0.95 }),
            autonomy: makeAutonomy("auto", "destructive"),
            irreversible: true,
          }),
        ),
        "answer",
      );
      expect(action.answer).toBe("keep");
    });

    it("irreversible just below threshold + 0.05 → escalate", () => {
      const gate = new RuleGate();
      const action = as(
        gate.decide(
          makeInput({
            settings: makeSettings({ confidenceThreshold: 0.9 }),
            prediction: makePrediction({ confidence: 0.94 }),
            autonomy: makeAutonomy("auto", "destructive"),
            irreversible: true,
          }),
        ),
        "escalate",
      );
      expect(action.question).toContain("below threshold");
      expect(action.question).toContain("confidence 94%");
    });

    it("reversible at 0.90 answers while irreversible at 0.90 escalates", () => {
      const gate = new RuleGate();
      const base = { settings: makeSettings({ confidenceThreshold: 0.9 }), prediction: makePrediction({ confidence: 0.9 }), autonomy: makeAutonomy("auto") };
      as(gate.decide(makeInput({ ...base, irreversible: false })), "answer");
      as(gate.decide(makeInput({ ...base, irreversible: true })), "escalate");
    });

    it("effective threshold is capped at 0.99", () => {
      const gate = new RuleGate();
      const settings = makeSettings({ confidenceThreshold: 0.98 });
      as(
        gate.decide(
          makeInput({
            settings,
            prediction: makePrediction({ confidence: 0.98 }),
            autonomy: makeAutonomy("auto"),
            irreversible: true,
          }),
        ),
        "escalate",
      );
      as(
        gate.decide(
          makeInput({
            settings,
            prediction: makePrediction({ confidence: 0.99 }),
            autonomy: makeAutonomy("auto"),
            irreversible: true,
          }),
        ),
        "answer",
      );
    });

    it("confidence 1.0 answers even when irreversible with a high threshold", () => {
      const gate = new RuleGate();
      as(
        gate.decide(
          makeInput({
            settings: makeSettings({ confidenceThreshold: 0.99 }),
            prediction: makePrediction({ confidence: 1 }),
            autonomy: makeAutonomy("auto"),
            irreversible: true,
          }),
        ),
        "answer",
      );
    });
  });
});

// ─── 6. Fallback delegation (replaces step 3 only) ────────────────────

describe("RuleGate fallback PolicyGate", () => {
  it("delegates step 3 to fallback for non-credential, non-cooldown decisions", () => {
    const result: HookAction = { action: "deny", reason: "from fallback" };
    const fallback: PolicyGate = { decide: vi.fn(() => result) };
    const gate = new RuleGate({ fallback });
    const input = makeInput({ autonomy: makeAutonomy("auto") });
    expect(gate.decide(input)).toEqual(result);
    expect(fallback.decide).toHaveBeenCalledTimes(1);
    expect(fallback.decide).toHaveBeenCalledWith(input);
  });

  it("red line still runs before fallback: credential decision escalates and fallback is not called", () => {
    const fallback: PolicyGate = { decide: vi.fn(() => ({ action: "allow" }) as HookAction) };
    const gate = new RuleGate({ fallback });
    as(
      gate.decide(
        makeInput({ decision: makeDecision({ proposed: "Bash: security dump-keychain" }), autonomy: makeAutonomy("shadow") }),
      ),
      "escalate",
    );
    expect(fallback.decide).not.toHaveBeenCalled();
  });

  it("interrupt rule still runs before fallback: interrupt decision allows and fallback is not called", () => {
    const fallback: PolicyGate = { decide: vi.fn(() => ({ action: "answer", answer: "x", decisionId: "y" }) as HookAction) };
    const gate = new RuleGate({ fallback });
    expect(gate.decide(makeInput({ decision: userSignalDecision("interrupted") }))).toEqual({ action: "allow" });
    expect(fallback.decide).not.toHaveBeenCalled();
  });

  it("cooldown still runs after fallback: a fallback answer is converted to a paused escalate", () => {
    const fallback: PolicyGate = { decide: () => ({ action: "answer", answer: "maybe", decisionId: "fb-1" }) };
    const gate = new RuleGate({ fallback });
    gate.observeUserSignal("interrupt");
    const action = as(gate.decide(makeInput({ autonomy: makeAutonomy("auto") })), "escalate");
    expect(action.question).toContain("paused");
    expect(action.decisionId).toBe("fb-1");
  });

  it("fallback is not consulted for credential decisions even during cooldown", () => {
    const fallback: PolicyGate = { decide: vi.fn(() => ({ action: "allow" }) as HookAction) };
    const gate = new RuleGate({ fallback });
    gate.observeUserSignal("interrupt");
    as(
      gate.decide(makeInput({ decision: makeDecision({ proposed: "Bash: cat ~/.ssh/config" }) })),
      "escalate",
    );
    expect(fallback.decide).not.toHaveBeenCalled();
  });
});

// ─── 7. Determinism and session isolation ─────────────────────────────

describe("RuleGate determinism and state", () => {
  it("decide() returns identical results for identical state and inputs", () => {
    const input = makeInput({ prediction: makePrediction({ confidence: 0.93 }), autonomy: makeAutonomy("auto") });
    const a = new RuleGate().decide(input);
    const b = new RuleGate().decide(input);
    expect(a).toEqual(b);
    const gate = new RuleGate();
    expect(gate.decide(input)).toEqual(gate.decide(input));
  });

  it("decide() is deterministic under an identical cooldown state", () => {
    const build = () => {
      const g = new RuleGate();
      g.observeUserSignal("interrupt");
      return g;
    };
    const input = makeInput({ prediction: makePrediction({ confidence: 0.99 }), autonomy: makeAutonomy("auto") });
    expect(build().decide(input)).toEqual(build().decide(input));
  });

  it("one RuleGate per session: cooldown on one instance does not affect another", () => {
    const sessionA = new RuleGate();
    const sessionB = new RuleGate();
    sessionA.observeUserSignal("interrupt");
    const input = makeInput({ prediction: makePrediction({ confidence: 0.99 }), autonomy: makeAutonomy("auto") });
    as(sessionA.decide(input), "escalate");
    as(sessionB.decide(input), "answer");
  });

  it("an interrupt decision on one instance does not pause a different instance", () => {
    const sessionA = new RuleGate();
    const sessionB = new RuleGate();
    sessionA.decide(makeInput({ decision: userSignalDecision("reject") }));
    as(
      sessionB.decide(makeInput({ prediction: makePrediction({ confidence: 0.99 }), autonomy: makeAutonomy("auto") })),
      "answer",
    );
  });
});
