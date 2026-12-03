import { describe, expect, it } from "vitest";

import { useBuilderStore } from "@/lib/builder/store";

function open(rowId: string, settings: Record<string, unknown>) {
  useBuilderStore.getState().loadFlow({ nodes: [], edges: [], settings: settings as never, variables: [], agentRowId: rowId });
}

describe("opening a saved agent in the builder", () => {
  it("does not carry the previous agent's ids into it", () => {
    open("row-a", { agentName: "A", agentId: "row-a", conversationFlowId: "cf-a", deployedAgentName: "A" });
    open("row-b", { agentName: "B" });
    const s = useBuilderStore.getState().settings as Record<string, unknown>;
    expect(s.agentName).toBe("B");
    expect(s.agentId).toBeUndefined();
    expect(s.conversationFlowId).toBeUndefined();
    expect(s.deployedAgentName).toBeUndefined();
    expect(useBuilderStore.getState().currentAgentRowId).toBe("row-b");
  });

  it("keeps the agent's own ids", () => {
    open("row-c", { agentName: "C", agentId: "agent_c" });
    expect((useBuilderStore.getState().settings as Record<string, unknown>).agentId).toBe("agent_c");
  });
});
