/**
 * Pipeline insights: conversion between stages, and one lead's interaction history.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

import { computePipelineConversion, type PipelineConversion, type StageVisit } from "./pipeline-conversion.shared";
import { effectiveStage, stageLabel } from "./pipeline-stages.shared";

type Sb = any;

async function isWbahWorkspace(sb: Sb, workspaceId: string): Promise<boolean> {
  const { data } = await sb.from("workspaces").select("slug").eq("id", workspaceId).maybeSingle();
  return data?.slug === "webuyanyhouse";
}

/** Stage history for these leads, as visits to effective stages. Empty before the migration. */
async function loadStageVisits(sb: Sb, workspaceId: string, leadIds: string[]): Promise<StageVisit[]> {
  const visits: StageVisit[] = [];
  for (let i = 0; i < leadIds.length; i += 300) {
    const chunk = leadIds.slice(i, i + 300);
    const { data, error } = await sb
      .from("lead_stage_events")
      .select("lead_id, to_pipeline_stage, to_status, to_listing_stage, created_at")
      .eq("workspace_id", workspaceId)
      .in("lead_id", chunk)
      .order("created_at", { ascending: true })
      .limit(10_000);
    if (error) return []; // table not migrated yet: figures without time-in-stage
    for (const e of (data ?? []) as Array<Record<string, string | null>>) {
      visits.push({
        leadId: String(e.lead_id),
        stage: effectiveStage({ pipeline_stage: e.to_pipeline_stage, status: e.to_status, listing_stage: e.to_listing_stage }),
        at: String(e.created_at),
      });
    }
  }
  return visits;
}

export const getPipelineConversion = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) =>
    z.object({ days: z.number().int().positive().max(3650).nullable().optional() }).parse(input ?? {}),
  )
  .handler(async ({ context, data }): Promise<PipelineConversion & { days: number | null }> => {
    const { supabase, workspaceId } = context;
    const { loadPipelineLeads } = await import("./pipeline-leads.server");
    const all = await loadPipelineLeads(context);
    const since = data.days ? Date.now() - data.days * 86_400_000 : null;
    // A cohort: leads created in the period, followed wherever they are now.
    const leads = since === null ? all : all.filter((l) => l.created_at && Date.parse(l.created_at) >= since);
    const visits =
      workspaceId && leads.length > 0 && !(await isWbahWorkspace(supabase as Sb, workspaceId))
        ? await loadStageVisits(supabase as Sb, workspaceId, leads.map((l) => l.id))
        : [];
    return {
      days: data.days ?? null,
      ...computePipelineConversion(
        leads.map((l) => ({ id: l.id, stage: l.effective_stage, createdAt: l.created_at })),
        visits,
      ),
    };
  });

// ── Interaction history ──────────────────────────────────────────────────────

export type InteractionKind = "call" | "email" | "whatsapp" | "note" | "booking" | "stage" | "assignment" | "created";

export interface Interaction {
  id: string;
  kind: InteractionKind;
  at: string;
  title: string;
  detail: string | null;
  /** Inbound / outbound for messages and calls, when known. */
  direction?: "inbound" | "outbound" | null;
  status?: string | null;
  link?: string | null;
}

function digits(phone: string | null | undefined): string {
  return String(phone ?? "").replace(/\D/g, "");
}

function minutes(seconds: unknown): string | null {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return null;
  return s < 60 ? `${Math.round(s)}s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

async function namesFor(ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((v): v is string => !!v))];
  const out = new Map<string, string>();
  if (wanted.length === 0) return out;
  const { data } = await (supabaseAdmin as Sb).from("profiles").select("user_id, full_name, email").in("user_id", wanted);
  for (const p of (data ?? []) as Array<{ user_id: string; full_name: string | null; email: string | null }>) {
    out.set(p.user_id, p.full_name || p.email || "a teammate");
  }
  return out;
}

function callInteraction(c: Record<string, any>): Interaction {
  const inbound = String(c.call_type ?? "").toLowerCase().includes("inbound");
  const bits = [minutes(c.duration_seconds), c.agent_name, c.sentiment ? `${c.sentiment} sentiment` : null].filter(Boolean);
  return {
    id: `call:${c.id}`,
    kind: "call",
    at: String(c.started_at ?? c.created_at),
    title: `${inbound ? "Inbound" : "Outbound"} call${bits.length ? ` · ${bits.join(" · ")}` : ""}`,
    detail: (c.call_summary as string | null) || (c.call_outcome as string | null) || null,
    direction: inbound ? "inbound" : "outbound",
    status: (c.disconnection_reason as string | null) ?? (c.call_status as string | null) ?? null,
    link: (c.recording_url as string | null) ?? null,
  };
}

export const getLeadInteractionHistory = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) => z.object({ leadId: z.string().min(1), phone: z.string().nullable().optional() }).parse(input))
  .handler(async ({ context, data }): Promise<Interaction[]> => {
    const { supabase, workspaceId, userId } = context;
    if (!workspaceId) return [];
    const sb = supabase as Sb;

    // Same access rule as the lead drawer: restricted roles see only their own leads, and the
    // phone is always the stored one, never the caller's.
    const { resolvePermissions } = await import("@/lib/permissions/permissions.server");
    const perms = await resolvePermissions(workspaceId, userId);

    if (await isWbahWorkspace(sb, workspaceId)) {
      if (perms.assignedRecordsOnly) return [];
      return wbahHistory(workspaceId, data.leadId, data.phone ?? null);
    }

    let leadQ = sb.from("leads").select("id, phone, email, created_at").eq("id", data.leadId).eq("workspace_id", workspaceId);
    if (perms.assignedRecordsOnly) leadQ = leadQ.eq("assigned_to", userId);
    const { data: lead } = await leadQ.maybeSingle();
    if (!lead) return [];
    const phone = digits(lead.phone);

    const db = supabaseAdmin as Sb;
    const [calls, callsByPhone, emails, whatsapp, notes, bookings, stages, assignments] = await Promise.all([
      db.from("calls").select("*").eq("workspace_id", workspaceId).eq("lead_id", lead.id).order("created_at", { ascending: false }).limit(100),
      phone.length >= 7
        ? db.from("calls").select("*").eq("workspace_id", workspaceId).is("lead_id", null)
            .or(`to_number.ilike.*${phone.slice(-10)},from_number.ilike.*${phone.slice(-10)}`)
            .order("created_at", { ascending: false }).limit(50)
        : Promise.resolve({ data: [] }),
      db.from("lead_email_log").select("*").eq("workspace_id", workspaceId).eq("lead_id", lead.id).order("created_at", { ascending: false }).limit(100),
      db.from("whatsapp_messages").select("id, body, direction, status, created_at, sent_at, media_filename, lead_id, contact_phone")
        .eq("workspace_id", workspaceId)
        .or(phone.length >= 7 ? `lead_id.eq.${lead.id},contact_phone.ilike.*${phone.slice(-10)}` : `lead_id.eq.${lead.id}`)
        .order("created_at", { ascending: false }).limit(100),
      db.from("entity_notes").select("id, body, created_at, created_by").eq("workspace_id", workspaceId).eq("entity_type", "lead").eq("entity_id", lead.id).order("created_at", { ascending: false }).limit(100),
      db.from("calendar_bookings").select("id, title, start_at, status, meeting_url, created_at").eq("workspace_id", workspaceId).eq("lead_id", lead.id).limit(50),
      db.from("lead_stage_events").select("*").eq("workspace_id", workspaceId).eq("lead_id", lead.id).order("created_at", { ascending: false }).limit(100),
      db.from("lead_assignment_audit").select("*").eq("workspace_id", workspaceId).eq("lead_id", lead.id).order("created_at", { ascending: false }).limit(50),
    ]);

    const rows = <T,>(r: { data?: T[] | null }) => (r?.data ?? []) as T[];
    const people = await namesFor([
      ...rows<any>(notes).map((n) => n.created_by),
      ...rows<any>(stages).map((s) => s.changed_by),
      ...rows<any>(assignments).flatMap((a) => [a.assigned_by, a.assigned_to, a.previous_assigned_to]),
      ...rows<any>(emails).map((e) => e.created_by),
    ]);
    const who = (id: string | null | undefined) => (id ? people.get(id) ?? "a teammate" : null);

    const items: Interaction[] = [];
    const seenCalls = new Set<string>();
    for (const c of [...rows<any>(calls), ...rows<any>(callsByPhone)]) {
      if (seenCalls.has(c.id)) continue;
      seenCalls.add(c.id);
      items.push(callInteraction(c));
    }
    for (const e of rows<any>(emails)) {
      const how = e.trigger === "campaign" ? "Campaign email" : e.trigger === "auto_new_lead" ? "Automatic email" : "Email";
      items.push({
        id: `email:${e.id}`,
        kind: "email",
        at: e.created_at,
        title: `${how}${e.created_by ? ` by ${who(e.created_by)}` : ""}`,
        detail: e.subject ?? null,
        direction: "outbound",
        status: e.status === "failed" ? `failed${e.error ? `: ${String(e.error).slice(0, 120)}` : ""}` : e.status,
      });
    }
    for (const m of rows<any>(whatsapp)) {
      const inbound = String(m.direction ?? "").toLowerCase().startsWith("in");
      items.push({
        id: `wa:${m.id}`,
        kind: "whatsapp",
        at: m.sent_at ?? m.created_at,
        title: inbound ? "WhatsApp received" : "WhatsApp sent",
        detail: m.body || (m.media_filename ? `📎 ${m.media_filename}` : null),
        direction: inbound ? "inbound" : "outbound",
        status: m.status ?? null,
      });
    }
    for (const n of rows<any>(notes)) {
      items.push({ id: `note:${n.id}`, kind: "note", at: n.created_at, title: `Note${n.created_by ? ` by ${who(n.created_by)}` : ""}`, detail: n.body ?? null });
    }
    for (const b of rows<any>(bookings)) {
      items.push({
        id: `booking:${b.id}`,
        kind: "booking",
        at: b.created_at ?? b.start_at,
        title: `Appointment ${b.status === "cancelled" ? "cancelled" : "booked"}${b.start_at ? ` for ${new Date(b.start_at).toUTCString().slice(0, 22)} UTC` : ""}`,
        detail: b.title ?? null,
        status: b.status ?? null,
        link: b.meeting_url ?? null,
      });
    }
    for (const s of rows<any>(stages)) {
      const to = effectiveStage({ pipeline_stage: s.to_pipeline_stage, status: s.to_status, listing_stage: s.to_listing_stage });
      const isFirst = s.from_pipeline_stage == null && s.from_status == null && s.from_listing_stage == null;
      if (isFirst) {
        items.push({ id: `stage:${s.id}`, kind: "created", at: s.created_at, title: `Added to the pipeline in ${stageLabel(to)}`, detail: null });
        continue;
      }
      const from = effectiveStage({ pipeline_stage: s.from_pipeline_stage, status: s.from_status, listing_stage: s.from_listing_stage });
      if (from === to) continue; // a status change inside the same column
      items.push({
        id: `stage:${s.id}`,
        kind: "stage",
        at: s.created_at,
        title: `Moved ${stageLabel(from)} → ${stageLabel(to)}`,
        detail: s.changed_by ? `by ${who(s.changed_by)}` : "automatically",
      });
    }
    for (const a of rows<any>(assignments)) {
      items.push({
        id: `assign:${a.id}`,
        kind: "assignment",
        at: a.created_at,
        title: a.assigned_to ? `Assigned to ${who(a.assigned_to)}` : "Unassigned",
        detail: a.assigned_by ? `by ${who(a.assigned_by)}` : null,
      });
    }
    if (!items.some((i) => i.kind === "created") && lead.created_at) {
      items.push({ id: `created:${lead.id}`, kind: "created", at: lead.created_at, title: "Lead created", detail: null });
    }

    return items
      .filter((i) => i.at && Number.isFinite(Date.parse(i.at)))
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, 300);
  });

async function wbahHistory(workspaceId: string, leadId: string, phone: string | null): Promise<Interaction[]> {
  const { getWbahCallsAggregate } = await import("@/lib/integrations/webespokeEnterprise/wbah-leads.server");
  const db = supabaseAdmin as Sb;
  let key = digits(phone);
  if (!key && !leadId.startsWith("crm:")) {
    const { data: row } = await db.from("wbah_calls").select("phone").eq("id", leadId).maybeSingle();
    key = digits(row?.phone);
  }
  if (!key && leadId.startsWith("crm:")) key = leadId.slice(4);
  const aggregate = await getWbahCallsAggregate(workspaceId);
  const calls = (key ? aggregate.byPhone.get(key) : null) ?? [];
  const { data: notes } = await db
    .from("entity_notes")
    .select("id, body, created_at, created_by")
    .eq("workspace_id", workspaceId)
    .eq("entity_type", "lead")
    .eq("entity_id", leadId);
  const people = await namesFor(((notes ?? []) as any[]).map((n) => n.created_by));
  const items: Interaction[] = [
    ...(calls as any[]).map(callInteraction),
    ...((notes ?? []) as any[]).map((n) => ({
      id: `note:${n.id}`,
      kind: "note" as const,
      at: n.created_at,
      title: `Note${n.created_by ? ` by ${people.get(n.created_by) ?? "a teammate"}` : ""}`,
      detail: n.body ?? null,
    })),
  ];
  return items.filter((i) => i.at && Number.isFinite(Date.parse(i.at))).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
