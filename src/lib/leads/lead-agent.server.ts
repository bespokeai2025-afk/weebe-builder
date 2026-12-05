/**
 * Create an agent from a lead's sales intake. Loaded with `await import()` from
 * lead-agent.functions.ts handlers only.
 *
 * Reads and writes go through the signed-in user's client, so row-level security decides which
 * leads and template agents they can use, exactly as in the rest of the app.
 */
import { readSalesIntake } from "./sales-intake.shared";
import {
  agentDefaultsFromLead,
  knowledgeDocFromLead,
  mergeAgentDefaults,
  settingsFromTemplate,
  simpleReceptionistFlow,
} from "./lead-agent.shared";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sb = any;

export type CreateAgentFromLeadResult =
  | { status: "created"; agentId: string; name: string }
  | { status: "exists"; agentId: string; name: string };

export async function createAgentFromLeadCore(
  supabase: Sb,
  workspaceId: string,
  userId: string,
  input: { leadId: string; templateAgentId: string | null; replaceExisting?: boolean },
): Promise<CreateAgentFromLeadResult> {
  const { data: lead, error: leadErr } = await supabase
    .from("leads")
    .select("id, company_name, full_name, meta")
    .eq("id", input.leadId)
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (leadErr) throw new Error(leadErr.message);
  if (!lead) throw new Error("Lead not found.");
  const meta = (lead.meta && typeof lead.meta === "object" ? lead.meta : {}) as Record<string, unknown>;
  const intake = readSalesIntake(meta);
  if (!intake) throw new Error("This lead has no sales details yet — add them with Add Lead first.");

  // One agent per lead unless asked again: the button opens the existing one.
  const existingId = typeof meta.created_agent_id === "string" ? meta.created_agent_id : "";
  if (existingId && !input.replaceExisting) {
    const { data: existing } = await supabase.from("agents").select("id, name").eq("id", existingId).maybeSingle();
    if (existing) return { status: "exists", agentId: existing.id as string, name: existing.name as string };
  }

  const companyName = String(lead.company_name ?? lead.full_name ?? "").trim();
  const fromLead = agentDefaultsFromLead({ companyName, intake });
  const doc = knowledgeDocFromLead({ companyName, intake });
  const now = new Date().toISOString();
  const kbDoc = doc ? { id: `kb-lead-${lead.id}`, name: doc.name, type: "text" as const, content: doc.content, addedAt: now } : null;

  let name: string;
  let flowData: Record<string, unknown>;
  let variables: unknown[];
  let settings: Record<string, unknown>;
  if (input.templateAgentId) {
    const { data: tpl, error: tplErr } = await supabase
      .from("agents")
      .select("name, flow_data, settings, variables")
      .eq("id", input.templateAgentId)
      .eq("workspace_id", workspaceId)
      .maybeSingle();
    if (tplErr) throw new Error(tplErr.message);
    if (!tpl) throw new Error("Template agent not found.");
    const tplSettings = settingsFromTemplate((tpl.settings ?? {}) as Record<string, unknown>);
    const tplDocs = Array.isArray(tplSettings.kbDocuments) ? (tplSettings.kbDocuments as Array<{ id?: string }>) : [];
    name = `${companyName || "New client"} — ${tpl.name as string}`;
    flowData = (tpl.flow_data ?? {}) as Record<string, unknown>;
    variables = Array.isArray(tpl.variables) ? (tpl.variables as unknown[]) : [];
    settings = {
      ...tplSettings,
      agentName: name,
      defaultVariables: mergeAgentDefaults(tplSettings.defaultVariables, fromLead),
      kbDocuments: kbDoc ? [...tplDocs.filter((d) => d.id !== kbDoc.id), kbDoc] : tplDocs,
    };
  } else {
    const flow = simpleReceptionistFlow();
    name = `${companyName || "New client"} receptionist`;
    flowData = { nodes: flow.nodes, edges: flow.edges };
    variables = [];
    settings = {
      agentName: name,
      globalPrompt: flow.globalPrompt,
      startSpeaker: "agent",
      defaultVariables: fromLead,
      kbDocuments: kbDoc ? [kbDoc] : [],
    };
  }
  settings.sourceLeadId = lead.id;

  const { requireResourceCapacity } = await import("@/lib/packages/entitlements.server");
  await requireResourceCapacity(workspaceId, "agents");

  const { data: row, error: insErr } = await supabase
    .from("agents")
    .insert({ user_id: userId, workspace_id: workspaceId, retell_agent_id: null, name, flow_data: flowData, settings, variables })
    .select("id")
    .single();
  if (insErr || !row) throw new Error(insErr?.message ?? "The agent was not created.");

  await supabase
    .from("leads")
    .update({ meta: { ...meta, created_agent_id: row.id, created_agent_at: now } })
    .eq("id", lead.id)
    .eq("workspace_id", workspaceId);

  return { status: "created", agentId: row.id as string, name };
}
