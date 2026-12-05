import { describe, expect, it } from "vitest";

import {
  agentDefaultsFromLead,
  knowledgeDocFromLead,
  mergeAgentDefaults,
  settingsFromTemplate,
  simpleReceptionistFlow,
} from "@/lib/leads/lead-agent.shared";
import { emptySalesLeadDraft, salesIntakeFromDraft, EMPTY_OPERATIONS, EMPTY_BUSINESS } from "@/lib/leads/sales-intake.shared";
import { validateFlow } from "@/lib/builder/validate";
import { loadFlowFromAgent } from "@/lib/voice/graph/load";

const intake = (over: Record<string, unknown> = {}) =>
  salesIntakeFromDraft({
    ...emptySalesLeadDraft({ name: "Priya", userId: null }),
    full_name: "Dave",
    phone: "07700 900123",
    company_name: "Jones Plumbing",
    industry: "Plumbing",
    leadSource: "Referral",
    area: "Leeds",
    operations: { ...EMPTY_OPERATIONS, openingHours: "Mon–Fri 8–5", transferNumber: "07700 900999", outOfHours: "Take a message" },
    business: { ...EMPTY_BUSINESS, businessAddress: "1 High St, Leeds" },
    pricing: {
      services: [
        { service: "Boiler service", price: "£80", notes: "per visit" },
        { service: "Leak repair", price: "from £120", notes: "" },
      ],
      notes: "Free quotes",
      agentMayQuote: "yes",
    },
    ...over,
  } as never);

describe("an agent's business details from a lead", () => {
  it("takes the values the lead has, and leaves out empty ones", () => {
    expect(agentDefaultsFromLead({ companyName: "Jones Plumbing", intake: intake() })).toEqual([
      { name: "business_name", value: "Jones Plumbing" },
      { name: "service_area", value: "Leeds" },
      { name: "opening_hours", value: "Mon–Fri 8–5" },
      { name: "transfer_number", value: "07700 900999" },
    ]);
  });

  it("keeps the template's own details and sets the lead's over them", () => {
    const merged = mergeAgentDefaults(
      [{ name: "business_name", value: "Template Co" }, { name: "agent_name", value: "Sarah" }],
      [{ name: "business_name", value: "Jones Plumbing" }],
    );
    expect(merged).toEqual([
      { name: "business_name", value: "Jones Plumbing" },
      { name: "agent_name", value: "Sarah" },
    ]);
  });
});

describe("the knowledge document", () => {
  it("lists services with prices when the client said the agent may quote", () => {
    const doc = knowledgeDocFromLead({ companyName: "Jones Plumbing", intake: intake() })!;
    expect(doc.name).toBe("Jones Plumbing — services, prices and hours");
    expect(doc.content).toContain("- Boiler service: £80 — per visit");
    expect(doc.content).toContain("Free quotes");
    expect(doc.content).toContain("Opening hours: Mon–Fri 8–5");
    expect(doc.content).toContain("Areas covered: Leeds");
  });

  it("leaves prices out, and says the team will quote, when the client said no or wasn't asked", () => {
    for (const agentMayQuote of ["no", ""]) {
      const i = intake();
      i.pricing.agentMayQuote = agentMayQuote as never;
      const doc = knowledgeDocFromLead({ companyName: "Jones Plumbing", intake: i })!;
      expect(doc.content).toContain("- Boiler service: per visit");
      expect(doc.content).not.toContain("£80");
      expect(doc.content).not.toContain("Free quotes");
      expect(doc.content).toContain("Don't give prices. Say the team will provide a quote.");
    }
  });

  it("isn't created when the lead has nothing about the client", () => {
    const bare = salesIntakeFromDraft({ ...emptySalesLeadDraft(), company_name: "X" } as never);
    expect(knowledgeDocFromLead({ companyName: "X", intake: bare })).toBeNull();
  });
});

describe("copying a template agent", () => {
  it("drops what identifies the template, keeps its engine and voice", () => {
    const out = settingsFromTemplate({
      agentId: "agent_123",
      conversationFlowId: "cf_1",
      publishedSnapshot: { x: 1 },
      flowHistory: [1],
      deployedAgentName: "Old",
      sourceLeadId: "lead-old",
      rawAgent: { agent_id: "agent_123", version: 3, voice_id: "v" },
      rawConversationFlow: { conversation_flow_id: "cf_1", version: 2, start_speaker: "agent" },
      webeeVoiceName: "Sarah",
      deploymentMode: "WEBEE_NATIVE",
    });
    expect(out).toEqual({
      rawAgent: { voice_id: "v" },
      rawConversationFlow: { start_speaker: "agent" },
      webeeVoiceName: "Sarah",
      deploymentMode: "WEBEE_NATIVE",
    });
  });
});

describe("the simple receptionist (no template)", () => {
  it("passes the builder's checks with business details set, and loads for calls", () => {
    const flow = simpleReceptionistFlow();
    const defaults = [{ name: "business_name", value: "Jones Plumbing" }];
    const issues = validateFlow(flow.nodes as never, flow.edges as never, [], { defaultVariables: defaults });
    expect(issues.filter((i) => i.level === "error")).toEqual([]);
    expect(issues.map((i) => i.message).join(" ")).not.toMatch(/undefined variables|unreachable|not connected/);
    const loaded = loadFlowFromAgent(flow, { globalPrompt: flow.globalPrompt, defaultVariables: defaults });
    expect(loaded.warnings).toEqual([]);
    expect(loaded.flow.nodes?.length).toBe(3);
    expect(loaded.flow.global_prompt).toContain("receptionist for Jones Plumbing");
  });
});
