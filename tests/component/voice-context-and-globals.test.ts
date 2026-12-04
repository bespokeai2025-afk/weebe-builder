import { afterEach, describe, expect, it, vi } from "vitest";

import { globalGateOpens } from "@/lib/voice/graph/router";
import { loadFlowFromAgent } from "@/lib/voice/graph/load";
import { speechHistoryMessages } from "@/lib/voice/engine-config.shared";
import { validateFlow } from "@/lib/builder/validate";
import type { FlowNode } from "@/lib/builder/store";

afterEach(() => vi.unstubAllEnvs());

const EMERGENCY = "The caller describes an emergency happening now: a smell of gas, sparking or burning electrics, flooding or a bad leak";
const QUESTIONS = "The caller asks a question about building work itself: how a job is done, materials or regulations";
const PERSON = "The caller asks to speak to a person";

describe("when the anytime (global) steps are consulted", () => {
  it("opens on words from a global step's own condition, not a fixed keyword list", () => {
    expect(globalGateOpens("I can smell gas in the kitchen", [EMERGENCY])).toBe(true);
    expect(globalGateOpens("water is leaking everywhere", [EMERGENCY])).toBe(true);
    expect(globalGateOpens("It's my house.", [EMERGENCY, PERSON])).toBe(false);
    expect(globalGateOpens("07700 900123", [EMERGENCY, QUESTIONS])).toBe(false);
  });

  it("opens on a caller's question only when some global step is about questions", () => {
    expect(globalGateOpens("Do I need planning permission?", [QUESTIONS])).toBe(true);
    expect(globalGateOpens("Do I need planning permission?", [PERSON])).toBe(false);
  });

  it("still opens on the general cues (a person, opting out)", () => {
    expect(globalGateOpens("can I speak to a manager", [EMERGENCY])).toBe(true);
  });
});

describe("what the engine knows about an agent saved from the builder", () => {
  const flowData = {
    nodes: [{ id: "a", type: "conversation", position: { x: 0, y: 0 }, data: { kind: "conversation", label: "A", dialogue: "Hi", transitions: [], isStart: true } }],
    edges: [],
  };
  const columnVariables = [{ name: "customer_name", description: "Name", type: "string", defaultValue: "" }];

  it("reads the agent's fields from its variables column, so answers are captured and not asked again", () => {
    expect(loadFlowFromAgent(flowData, {}, {}).variableNames).toEqual([]);
    expect(loadFlowFromAgent(flowData, {}, {}, columnVariables).variableNames).toEqual(["customer_name"]);
  });

  it("still prefers fields stored on the flow itself", () => {
    const withOwn = { ...flowData, variables: [{ name: "email" }] };
    expect(loadFlowFromAgent(withOwn, {}, {}, columnVariables).variableNames).toEqual(["email"]);
  });
});

describe("conversation each reply sees", () => {
  it("defaults to five exchanges and follows the environment", () => {
    expect(speechHistoryMessages()).toBe(10);
    vi.stubEnv("WEBEE_NATIVE_SPEECH_HISTORY_MESSAGES", "16");
    expect(speechHistoryMessages()).toBe(16);
  });
});

describe("validation of a knowledge-base (return to previous) step", () => {
  it("is not called unconnected or a dead end", () => {
    const node = (id: string, extra: Record<string, unknown> = {}): FlowNode =>
      ({ id, type: "conversation", position: { x: 0, y: 0 }, data: { kind: "conversation", label: id, dialogue: "x", transitions: [], ...extra } }) as never;
    const nodes = [
      node("start", { isStart: true, transitions: [{ id: "t", target: "end", condition: "done" }] }),
      node("end"),
      node("kb", { isGlobalNode: true, globalNodeSetting: { condition: "asks a question", return_to_previous: true } }),
    ];
    const messages = validateFlow(nodes, [{ id: "e", source: "start", target: "end", sourceHandle: "t" }] as never).map((i) => i.message);
    expect(messages.filter((m) => m.includes('"kb"'))).toEqual([]);
  });
});
