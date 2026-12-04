/**
 * Server side of the Add Lead form: the option lists it offers and creating the lead.
 *
 * Loaded only with `await import()` from sales-intake.functions.ts handlers, so none of this
 * (or supabaseAdmin / the cache) is bundled for the browser.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { invalidateDashboardCache } from "@/lib/cache/redis.server";
import { resolvePermissions } from "@/lib/permissions/permissions.server";
import { MANUAL_LEAD_SOURCE, MANUAL_LEAD_SOURCE_LABEL } from "@/lib/dashboard/manual-lead.shared";
import { STAGE_TO_STATUS } from "@/lib/pipeline/pipeline-stages.shared";

import {
  buildSalesIntakeOptions,
  readSalesIntake,
  readSalesIntakeLists,
  type SalesIntakeLists,
  salesIntakeFromDraft,
  type SalesAgentRef,
  type SalesIntake,
  type SalesIntakeOptions,
  type SalesLeadDraft,
} from "./sales-intake.shared";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sb = supabaseAdmin as any;

/** How many recent hand-added leads the option lists learn from. */
const OPTION_HISTORY_LIMIT = 1000;

export async function getSalesIntakeOptionsCore(workspaceId: string, userId: string): Promise<SalesIntakeOptions> {
  const perms = await resolvePermissions(workspaceId, userId);
  if (!perms.isMember) throw new Error("Not a member of this workspace");

  const [{ data: rows }, { data: myProfile }, lists] = await Promise.all([
    sb
      .from("leads")
      .select("meta")
      .eq("workspace_id", workspaceId)
      .not("meta->sales_intake", "is", null)
      .order("created_at", { ascending: false })
      .limit(OPTION_HISTORY_LIMIT),
    sb.from("profiles").select("full_name, email").eq("user_id", userId).maybeSingle(),
    readWorkspaceLists(workspaceId),
  ]);
  const used = ((rows ?? []) as Array<{ meta: unknown }>)
    .map((r) => readSalesIntake(r.meta))
    .filter((i): i is SalesIntake => !!i);

  const me: SalesAgentRef | null = myProfile
    ? { name: (myProfile.full_name || myProfile.email || "").trim(), userId }
    : null;

  // Other members are offered only to people allowed to assign leads; everyone else picks
  // themselves, a name used before, or types one.
  let members: SalesAgentRef[] = [];
  if (perms.actionAccess?.lead_assignment) {
    const { listAssignableMembersCore } = await import("./lead-assignment.server");
    members = (await listAssignableMembersCore(workspaceId, userId)).map((m) => ({ name: m.name, userId: m.userId }));
  }
  return buildSalesIntakeOptions(used, members, me?.name ? me : null, lists);
}

async function readWorkspaceLists(workspaceId: string): Promise<SalesIntakeLists> {
  const { data, error } = await sb
    .from("workspace_settings")
    .select("sales_intake_options")
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  // Before the migration adds the column the form still works, on typed values alone.
  if (error) return readSalesIntakeLists(null);
  return readSalesIntakeLists(data?.sales_intake_options);
}

/** Replace the workspace's dropdown lists. Needs edit access to leads. */
export async function saveSalesIntakeListsCore(workspaceId: string, userId: string, lists: unknown): Promise<SalesIntakeLists> {
  const perms = await resolvePermissions(workspaceId, userId);
  if (!perms.isMember) throw new Error("Not a member of this workspace");
  const { pageLevelRank } = await import("@/lib/permissions/permissions.shared");
  if (pageLevelRank(String(perms.pageAccess?.leads ?? "hidden")) < pageLevelRank("edit")) {
    throw new Error("You don't have permission to change these lists.");
  }
  const clean = readSalesIntakeLists(lists);
  const { error } = await sb
    .from("workspace_settings")
    .update({ sales_intake_options: clean })
    .eq("workspace_id", workspaceId);
  if (error) {
    if (/sales_intake_options/.test(error.message)) {
      throw new Error("Run the migration 20261205000000_workspace_sales_intake_options.sql first.");
    }
    throw new Error(error.message);
  }
  return clean;
}

export interface DuplicateLead {
  id: string;
  name: string | null;
  company: string | null;
  matchedOn: "phone" | "email";
}

async function findDuplicate(workspaceId: string, phone: string, email: string | null): Promise<DuplicateLead | null> {
  const digits = phone.replace(/\D/g, "");
  const pick = (row: any, matchedOn: DuplicateLead["matchedOn"]): DuplicateLead => ({
    id: row.id,
    name: row.full_name ?? null,
    company: row.company_name ?? null,
    matchedOn,
  });
  if (digits.length >= 7) {
    // The last 9 digits match 07700 900123, +44 7700 900123 and 447700900123 alike.
    const { data } = await sb
      .from("leads")
      .select("id, full_name, company_name, phone")
      .eq("workspace_id", workspaceId)
      .ilike("phone", `%${digits.slice(-9)}`)
      .limit(1)
      .maybeSingle();
    if (data) return pick(data, "phone");
  }
  if (email) {
    const { data } = await sb
      .from("leads")
      .select("id, full_name, company_name")
      .eq("workspace_id", workspaceId)
      .ilike("email", email.replace(/[\\%_]/g, (m) => `\\${m}`))
      .limit(1)
      .maybeSingle();
    if (data) return pick(data, "email");
  }
  return null;
}

export type CreateSalesLeadResult =
  | { status: "created"; id: string; assignWarning: string | null }
  | { status: "duplicate"; duplicate: DuplicateLead };

/**
 * Insert the lead with the user's own client (RLS applies, as for any lead they add), then
 * assign it to the chosen sales agent when that agent is a workspace member.
 */
export async function createSalesLeadCore(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  workspaceId: string,
  userId: string,
  draft: SalesLeadDraft,
  allowDuplicate: boolean,
): Promise<CreateSalesLeadResult> {
  const intake = salesIntakeFromDraft(draft);
  const phone = draft.phone.trim();
  const email = draft.email.trim().toLowerCase() || null;

  if (!allowDuplicate) {
    const duplicate = await findDuplicate(workspaceId, phone, email);
    if (duplicate) return { status: "duplicate", duplicate };
  }

  const agentId = intake.salesAgent.userId;
  const now = new Date().toISOString();
  const { data: row, error } = await supabase
    .from("leads")
    .insert({
      workspace_id: workspaceId,
      full_name: draft.full_name.trim(),
      phone,
      email,
      company_name: draft.company_name.trim(),
      business_type: intake.industry,
      business_address: intake.area,
      next_step: intake.nextStep,
      notes: draft.notes.trim() || null,
      source: MANUAL_LEAD_SOURCE,
      source_detail: intake.leadSource,
      lead_origin: "manual",
      pipeline_stage: draft.stage,
      status: STAGE_TO_STATUS[draft.stage],
      // Adding a lead for yourself needs no assignment permission.
      ...(agentId === userId ? { assigned_to: userId, assigned_by: userId, assigned_at: now } : {}),
      meta: { sales_intake: intake, sales_intake_by: userId, sales_intake_at: now },
    })
    .select("id")
    .single();
  if (error || !row) throw new Error(error?.message ?? "The lead was not created");
  const leadId = row.id as string;

  let assignWarning: string | null = null;
  if (agentId && agentId !== userId) {
    try {
      const { assignLeadsCore } = await import("./lead-assignment.server");
      await assignLeadsCore(workspaceId, userId, { leadIds: [leadId], assignedTo: agentId });
    } catch (e) {
      assignWarning = `Saved with ${intake.salesAgent.name} as the sales agent, but not assigned to them: ${(e as Error).message}`;
    }
  }

  invalidateDashboardCache(workspaceId);
  try {
    const { notifyNewLead } = await import("@/lib/lead-gen/lead-notify.server");
    await notifyNewLead({
      workspaceId,
      leadId,
      name: draft.full_name.trim(),
      phone,
      email,
      source: `${MANUAL_LEAD_SOURCE_LABEL} · ${intake.leadSource}`,
    });
  } catch {
    /* best-effort, as for every new lead */
  }
  const { triggerAutoCallForNewLead } = await import("@/lib/qualification/auto-call.server");
  await triggerAutoCallForNewLead(supabase, { workspaceId, leadId });
  return { status: "created", id: leadId, assignWarning };
}
