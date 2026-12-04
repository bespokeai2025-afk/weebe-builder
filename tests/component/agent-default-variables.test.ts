import { describe, expect, it } from "vitest";

import {
  cleanDefaultVariables,
  defaultVariableValues,
  defaultVariablesFromRetell,
  normalizeVariableName,
} from "@/lib/builder/default-variables.shared";
import { collectTestCallFields, unknownTemplateVars } from "@/lib/builder/flow-variables";
import { validateFlow } from "@/lib/builder/validate";
import { fillKnownVariables } from "@/lib/voice/graph/load";
import type { FlowNode } from "@/lib/builder/store";

const node = (id: string, dialogue: string, extra: Record<string, unknown> = {}): FlowNode =>
  ({ id, type: "conversation", position: { x: 0, y: 0 }, data: { kind: "conversation", label: id, dialogue, transitions: [], ...extra } }) as never;

describe("business details (agent default variables)", () => {
  it("turns what people type into a variable name", () => {
    expect(normalizeVariableName("Business name")).toBe("business_name");
    expect(normalizeVariableName("{{business name}}")).toBe("business_name");
    expect(normalizeVariableName("  Opening-Hours ")).toBe("opening_hours");
  });

  it("keeps one entry per name, and only set values go on a call", () => {
    const list = [
      { name: "Business name", value: "Old" },
      { name: "business_name", value: " Smith Builders " },
      { name: "service_area", value: "" },
      { name: "", value: "x" },
    ];
    expect(cleanDefaultVariables(list)).toEqual([
      { name: "business_name", value: "Smith Builders" },
      { name: "service_area", value: "" },
    ]);
    expect(defaultVariableValues({ defaultVariables: list })).toEqual({ business_name: "Smith Builders" });
  });

  it("round-trips Retell's default_dynamic_variables", () => {
    expect(defaultVariablesFromRetell({ business_name: "Smith Builders", "Agent Name": "Sarah" })).toEqual([
      { name: "business_name", value: "Smith Builders" },
      { name: "agent_name", value: "Sarah" },
    ]);
  });

  it("counts as defined in the builder, so prompts using it aren't flagged", () => {
    const nodes = [node("greet", "Thanks for calling {{business_name}}")];
    expect(unknownTemplateVars(nodes).map((h) => h.name)).toEqual(["business_name"]);
    expect(unknownTemplateVars(nodes, [], [{ name: "business_name", value: "" }])).toEqual([]);
  });

  it("pre-fills the test-call form with the agent's value", () => {
    const nodes = [node("greet", "Thanks for calling {{business_name}}")];
    const fields = collectTestCallFields(nodes, [], new Date(), { defaultVariables: [{ name: "business_name", value: "Smith Builders" }] });
    expect(fields.find((f) => f.name === "business_name")?.suggested).toBe("Smith Builders");
  });

  it("fills the main prompt with values the call has, and leaves unset ones as written", () => {
    expect(fillKnownVariables("You work for {{business_name}} in {{service_area}}.", { business_name: "Smith Builders", service_area: "" })).toBe(
      "You work for Smith Builders in {{service_area}}.",
    );
  });
});

describe("validation of anytime (global) steps", () => {
  it("doesn't call a global step or what follows it unreachable", () => {
    const nodes = [
      node("start", "Hello", { isStart: true, transitions: [] }),
      node("emergency", "Stay calm", { isGlobalNode: true, globalNodeSetting: { condition: "emergency" }, transitions: [{ id: "t1", target: "after", condition: "Any answer" }] }),
      node("after", "Take details"),
    ];
    const edges = [{ id: "e1", source: "emergency", target: "after", sourceHandle: "t1" }];
    const messages = validateFlow(nodes, edges as never).map((i) => i.message);
    expect(messages.some((m) => /unreachable/.test(m))).toBe(false);
  });
});
