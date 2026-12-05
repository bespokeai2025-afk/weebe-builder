import { describe, expect, it } from "vitest";

import { carriesMoreThanANo, tryHeuristicEdgeIndex } from "@/lib/voice/graph/router";
import { ConversationVm } from "@/lib/voice/graph/vm";
import { useBuilderStore } from "@/lib/builder/store";
import type { ConversationFlow, VmDirective, VmLlm } from "@/lib/voice/graph/types";

describe("a reply that starts with 'no'", () => {
  const TRADES = [
    "Heating, boilers, plumbing or leaks",
    "Electrical work: wiring, sockets, or electrics tripping or not working",
    "Carpentry: doors, windows, flooring or woodwork",
  ];

  it("isn't matched to a condition just because it contains 'not'", () => {
    expect(carriesMoreThanANo("No, I want to do carpentry job.")).toBe(true);
    expect(tryHeuristicEdgeIndex(TRADES, "No, I want to do carpentry job.")).not.toBe(1);
  });

  it("is still a plain no when that's all it says", () => {
    for (const t of ["no", "No thanks", "no, not really", "nope, sorry"]) expect(carriesMoreThanANo(t)).toBe(false);
    expect(tryHeuristicEdgeIndex(["The caller agrees", "The caller does not want it"], "no thanks")).toBe(1);
  });
});

describe("check steps skip questions the call already has answers to", () => {
  const llm: VmLlm = {
    async generate() {
      return "a generated line";
    },
    async *generateStream() {
      yield "a generated line";
    },
    async classify() {
      return -1;
    },
    async extract() {
      return {};
    },
  } as never;
  const flow = (): ConversationFlow =>
    ({
      start_node_id: "name-known",
      nodes: [
        {
          id: "name-known",
          type: "branch",
          edges: [{ id: "k", destination_node_id: "email", transition_condition: { type: "equation", prompt: "{{customer_name}}" } }],
          else_edge: { id: "e", destination_node_id: "name", transition_condition: { type: "prompt", prompt: "Else" } },
        },
        { id: "name", type: "conversation", instruction: { type: "static_text", text: "What's your name?" }, edges: [] },
        { id: "email", type: "conversation", instruction: { type: "static_text", text: "What's your email?" }, edges: [] },
      ],
    }) as never;
  const spoken = async (gen: AsyncGenerator<VmDirective>) => {
    const out: string[] = [];
    for await (const d of gen) if (d.type === "speak" && d.text) out.push(d.text);
    return out;
  };

  it("asks when the value isn't known", async () => {
    const vm = new ConversationVm({ flow: flow(), llm });
    expect(await spoken(vm.run({ type: "begin" }))).toEqual(["What's your name?"]);
  });

  it("skips straight on, saying nothing for the check, when it is", async () => {
    const vm = new ConversationVm({ flow: flow(), llm, variables: { customer_name: "Arjo Virani" } });
    expect(await spoken(vm.run({ type: "begin" }))).toEqual(["What's your email?"]);
    expect(vm.nodeId).toBe("email");
  });
});

describe("the builder remembers which saved version it has open", () => {
  it("keeps the version from load, and forgets it when another agent or an import replaces the flow", () => {
    const s = useBuilderStore.getState();
    s.loadFlow({ nodes: [], edges: [], agentRowId: "agent-a", agentVersion: "2026-12-05T06:52:37Z" });
    expect(useBuilderStore.getState().agentVersion).toBe("2026-12-05T06:52:37Z");
    s.setAgentVersion("2026-12-05T07:00:00Z");
    expect(useBuilderStore.getState().agentVersion).toBe("2026-12-05T07:00:00Z");
    s.loadFlow({ nodes: [], edges: [], agentRowId: "agent-b" });
    expect(useBuilderStore.getState().agentVersion).toBeNull();
  });
});
