import { describe, expect, it } from "vitest";

import { NODE_REGISTRY } from "@/lib/builder/node-registry";
import { WorkflowNodeDataSchema } from "@/lib/runtime/schema";

// A flow with a Begin node could not start a test call: the runtime schema's kind list had fallen
// behind the builder's ("Invalid enum value … received 'begin'").
describe("runtime definition accepts every node the builder can place", () => {
  it.each(NODE_REGISTRY.map((d) => [d.kind, d] as const))("%s", (kind, def) => {
    const parsed = WorkflowNodeDataSchema.safeParse({ label: def.label, ...def.defaultData, kind });
    expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
  });
});
