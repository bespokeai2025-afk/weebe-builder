/**
 * Turning a lead's sales intake into a new agent: the business details its prompts read
 * ({{business_name}}, {{opening_hours}} …) and a knowledge-base document of the client's
 * services, prices and hours.
 *
 * The agent itself is a copy of a template agent the user picks (its flow, voice and engine), or a
 * simple receptionist when they pick none. Nothing here is industry-specific: the content comes from
 * what was captured on the lead.
 */
import { cleanDefaultVariables, type AgentDefaultVariable } from "../builder/default-variables.shared";
import type { SalesIntake } from "./sales-intake.shared";

export interface LeadForAgent {
  companyName: string;
  intake: SalesIntake;
}

/** Business details the lead gives values for, as agent variables. Empty answers are left out. */
export function agentDefaultsFromLead({ companyName, intake }: LeadForAgent): AgentDefaultVariable[] {
  const o = intake.operations;
  const pairs: Array<[string, string]> = [
    ["business_name", companyName],
    ["service_area", intake.area ?? ""],
    ["opening_hours", o.openingHours],
    ["business_phone", o.businessNumber],
    ["transfer_number", o.transferNumber],
    ["website", o.website],
    ["appointment_length", o.appointmentLength],
  ];
  return cleanDefaultVariables(pairs.filter(([, v]) => v.trim()).map(([name, value]) => ({ name, value })));
}

/** The template's business details, with the lead's values set over them. */
export function mergeAgentDefaults(template: unknown, fromLead: AgentDefaultVariable[]): AgentDefaultVariable[] {
  const base = cleanDefaultVariables(template);
  const byName = new Map(base.map((v) => [v.name, v]));
  for (const v of fromLead) byName.set(v.name, v);
  return [...byName.values()];
}

/** Prices go into the agent's knowledge only when the client said it may tell callers. */
export function agentMayQuotePrices(intake: SalesIntake): boolean {
  return intake.pricing.agentMayQuote === "yes";
}

/** A knowledge-base document of the client's services, prices and hours, or null if nothing was captured. */
export function knowledgeDocFromLead({ companyName, intake }: LeadForAgent): { name: string; content: string } | null {
  const o = intake.operations;
  const quote = agentMayQuotePrices(intake);
  const sections: string[] = [];

  const services = intake.pricing.services;
  if (services.length) {
    const lines = services.map((s) => {
      const detail = [quote ? s.price : "", s.notes].filter(Boolean).join(" — ");
      return `- ${s.service}${detail ? `: ${detail}` : ""}`;
    });
    sections.push(`SERVICES${quote ? " AND PRICES" : ""}\n${lines.join("\n")}`);
  }
  const rules: string[] = [];
  if (intake.pricing.notes && quote) rules.push(intake.pricing.notes);
  rules.push(
    quote
      ? "Prices are a guide; the team confirms the final quote."
      : "Don't give prices. Say the team will provide a quote.",
  );
  sections.push(`PRICING\n${rules.map((r) => `- ${r}`).join("\n")}`);

  const hours: string[] = [];
  if (o.openingHours) hours.push(`Opening hours: ${o.openingHours}`);
  if (o.outOfHours) hours.push(`Out of hours: ${o.outOfHours}`);
  if (hours.length) sections.push(`HOURS\n${hours.map((h) => `- ${h}`).join("\n")}`);

  const about: string[] = [];
  if (intake.area) about.push(`Areas covered: ${intake.area}`);
  if (intake.business.businessAddress) about.push(`Address: ${intake.business.businessAddress}`);
  if (o.appointmentLength) about.push(`Typical appointment: ${o.appointmentLength}`);
  if (o.website) about.push(`Website: ${o.website}`);
  if (intake.business.yearsTrading) about.push(`Years trading: ${intake.business.yearsTrading}`);
  if (about.length) sections.push(`ABOUT THE BUSINESS\n${about.map((a) => `- ${a}`).join("\n")}`);

  // Pricing rules alone carry nothing about this client.
  if (!services.length && !hours.length && !about.length) return null;
  const name = `${companyName || "Business"} — services, prices and hours`;
  return { name, content: `${name}\n\n${sections.join("\n\n")}\n` };
}

/** Settings that identify the template agent itself and must not carry over to a copy. */
const TEMPLATE_IDENTITY_KEYS = ["agentId", "conversationFlowId", "publishedSnapshot", "flowHistory", "deployedAgentName", "sourceLeadId"];

/** The template's settings for a new agent: its own identity removed, round-trip ids cleared. */
export function settingsFromTemplate(template: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...template };
  for (const k of TEMPLATE_IDENTITY_KEYS) delete out[k];
  const rawAgent = out.rawAgent && typeof out.rawAgent === "object" ? { ...(out.rawAgent as Record<string, unknown>) } : null;
  if (rawAgent) {
    delete rawAgent.agent_id;
    delete rawAgent.version;
    out.rawAgent = rawAgent;
  }
  const rawFlow = out.rawConversationFlow && typeof out.rawConversationFlow === "object" ? { ...(out.rawConversationFlow as Record<string, unknown>) } : null;
  if (rawFlow) {
    delete rawFlow.conversation_flow_id;
    delete rawFlow.version;
    out.rawConversationFlow = rawFlow;
  }
  return out;
}

/**
 * A simple receptionist for when no template is picked: greet, help from the knowledge base, take
 * details for a call back, end. In the builder's own node format.
 */
export function simpleReceptionistFlow(): { nodes: unknown[]; edges: unknown[]; globalPrompt: string } {
  const node = (id: string, kind: string, label: string, dialogue: string, x: number, extra: Record<string, unknown> = {}) => ({
    id,
    type: kind,
    position: { x, y: 200 },
    data: { kind, label, dialogue, transitions: [], ...extra },
  });
  const nodes = [
    node("greeting", "conversation", "Greeting", "Hi, thanks for calling {{business_name}}. How can I help today?", 0, {
      isStart: true,
      instructionType: "static_text",
      transitions: [{ id: "t-greet", target: "help", condition: "The caller has said why they're calling", conditionType: "prompt" }],
    }),
    node(
      "help",
      "conversation",
      "Help the caller",
      "Help with what they asked, using the knowledge base. If you can't answer, or they want something done, take their name and best number so the team can call back, and read the number back.",
      320,
      { instructionType: "prompt", transitions: [{ id: "t-help", target: "end", condition: "The caller has nothing else", conditionType: "prompt" }] },
    ),
    node("end", "ending", "Goodbye", "", 640, { endingPrompt: "Thank them for calling {{business_name}} and say goodbye." }),
  ];
  const edges = [
    { id: "e-greet", source: "greeting", target: "help", sourceHandle: "t-greet", type: "flow" },
    { id: "e-help", source: "help", target: "end", sourceHandle: "t-help", type: "flow" },
  ];
  const globalPrompt =
    "You are the virtual receptionist for {{business_name}}. Be friendly and brief, one question at a time. " +
    "Answer from the knowledge base; never make up prices, availability or anything it doesn't say. " +
    "You're an AI assistant; say so if asked.";
  return { nodes, edges, globalPrompt };
}
