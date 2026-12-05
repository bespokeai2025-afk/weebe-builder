/**
 * Loading the sales pipeline's leads — server only.
 *
 * Kept out of pipeline.functions.ts: that file is also bundled for the browser (only server-function
 * bodies are stripped), so a plain exported helper there pulled the Redis cache and the admin
 * client — node:crypto — into the client, and every signed-in page failed to load.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { cacheWrap } from "@/lib/cache/redis.server";
import {
  findWbahBookingCall,
  isWbahRecordBooked,
  listWbahBookedContacts,
  phoneDigits,
  resolveWbahBookingFields,
} from "@/lib/dashboard/wbah-booking-meta";
import { getWbahCallsAggregate } from "@/lib/integrations/webespokeEnterprise/wbah-leads.server";
import { belongsOnSalesPipeline } from "@/lib/whatsapp/campaign-leads.shared";

import { readSalesIntake } from "@/lib/leads/sales-intake.shared";
import type { PipelineLead } from "./pipeline.functions";
import { effectiveStage, type PipelineStage } from "./pipeline-stages.shared";

function normalizePhone(p: string) {
  return p.replace(/[\s\-().]/g, "");
}

function mapLead(
  lead: Record<string, unknown>,
  hasPipelineStage: boolean,
  bookedIds: Set<string>,
  notedIds: Set<string>,
  docsPhones: Set<string>,
): PipelineLead {
  const id = lead.id as string;
  const ps = hasPipelineStage
    ? (lead.pipeline_stage as PipelineStage | null)
    : null;
  const effective = effectiveStage({
    pipeline_stage: ps,
    status: (lead.status as string | null) ?? null,
    listing_stage: ((lead.meta as Record<string, unknown> | null)?.listing_stage as string | undefined) ?? null,
  });
  const rawPhone = (lead.phone as string | null) ?? null;
  const normPhone = rawPhone ? normalizePhone(rawPhone) : null;
  return {
    id,
    full_name: (lead.full_name as string | null) ?? null,
    phone: rawPhone,
    email: (lead.email as string | null) ?? null,
    company_name: (lead.company_name as string | null) ?? null,
    status: (lead.status as string | null) ?? null,
    pipeline_stage: ps,
    effective_stage: effective,
    funding_amount: (lead.funding_amount as number | null) ?? null,
    monthly_revenue: (lead.monthly_revenue as number | null) ?? null,
    sale_amount: (lead.sale_amount as number | null) ?? ((lead.meta as any)?.sale_amount as number | null) ?? null,
    sentiment: (lead.sentiment as "positive" | "neutral" | "negative" | null) ?? null,
    call_outcome: (lead.call_outcome as string | null) ?? null,
    attempt_count: (lead.attempt_count as number | null) ?? null,
    interest_level: (lead.interest_level as "high" | "medium" | "low" | null) ?? null,
    last_contacted_at: (lead.last_contacted_at as string | null) ?? null,
    created_at: (lead.created_at as string | null) ?? null,
    source: (lead.source as string | null) ?? null,
    state_name: (lead.state_name as string | null) ?? null,
    assigned_to: (lead.assigned_to as string | null) ?? null,
    bookingFailed: Boolean((lead.meta as any)?.booking_failed),
    bookingError:
      typeof (lead.meta as any)?.booking_error === "string" && (lead.meta as any).booking_error.trim()
        ? ((lead.meta as any).booking_error as string).trim()
        : null,
    hasBooking: bookedIds.has(id),
    hasNotes: notedIds.has(id),
    hasDocuments: normPhone ? docsPhones.has(normPhone) : false,
    salesIntake: readSalesIntake(lead.meta),
    createdAgentId:
      typeof (lead.meta as Record<string, unknown> | null)?.created_agent_id === "string"
        ? ((lead.meta as Record<string, unknown>).created_agent_id as string)
        : null,
  };
}

async function fetchIndicators(
  sb: any,
  workspaceId: string,
): Promise<{ bookedIds: Set<string>; notedIds: Set<string>; docsPhones: Set<string> }> {
  const [bookingsRes, notesRes, docsRes] = await Promise.all([
    sb
      .from("calendar_bookings")
      .select("lead_id")
      .eq("workspace_id", workspaceId)
      .not("lead_id", "is", null),
    (supabaseAdmin as any)
      .from("entity_notes")
      .select("entity_id")
      .eq("workspace_id", workspaceId)
      .eq("entity_type", "lead"),
    (supabaseAdmin as any)
      .from("contact_documents")
      .select("contact_id")
      .eq("workspace_id", workspaceId)
      .eq("uploaded_by", "client"),
  ]);

  const bookedIds = new Set<string>(
    ((bookingsRes.data ?? []) as { lead_id: string }[]).map((r) => r.lead_id),
  );
  const notedIds = new Set<string>(
    ((notesRes.data ?? []) as { entity_id: string }[]).map((r) => r.entity_id),
  );

  // Resolve data_record IDs → phone numbers
  const docsPhones = new Set<string>();
  const rawContactIds = (docsRes.data ?? []) as { contact_id: string }[];
  const uniqueContactIds = [...new Set(rawContactIds.map((r) => r.contact_id))];
  if (uniqueContactIds.length > 0) {
    const { data: records } = await (supabaseAdmin as any)
      .from("data_records")
      .select("mobile_number")
      .in("id", uniqueContactIds);
    ((records ?? []) as { mobile_number: string | null }[]).forEach((r) => {
      if (r.mobile_number) docsPhones.add(normalizePhone(r.mobile_number));
    });
  }

  return { bookedIds, notedIds, docsPhones };
}

// ── WBAH pipeline (derived from wbah_calls + CRM bookings) ───────────────────
// Uses the same aggregate + CRM enrichment as Leads / Qualified / Calendar so
// booking detection and appointment fields never drift.
async function getWbahPipelineLeads(workspaceId: string): Promise<PipelineLead[]> {
  return cacheWrap(`webee:pipeline-leads:${workspaceId}`, 60, async () => {
    const aggregate = await getWbahCallsAggregate(workspaceId);
    const { byPhone } = aggregate;
    const bookedAll = listWbahBookedContacts(aggregate);
    const results: PipelineLead[] = [];
    const seen = new Set<string>();

    // entity_notes.entity_id is TEXT, so this also matches the synthetic
    // "crm:<digits>" ids used for CRM-only booked contacts below.
    const { data: notesRows } = await (supabaseAdmin as any)
      .from("entity_notes")
      .select("entity_id")
      .eq("workspace_id", workspaceId)
      .eq("entity_type", "lead");
    const notedIds = new Set<string>(
      ((notesRows ?? []) as { entity_id: string }[]).map((r) => r.entity_id),
    );

    for (const [key, calls] of byPhone) {
      calls.sort(
        (a, b) => (Date.parse(b.started_at ?? "") || 0) - (Date.parse(a.started_at ?? "") || 0),
      );
      const c = calls[0];
      const bookingCall = findWbahBookingCall(calls);
      const digits = phoneDigits(c.phone);
      const crm = digits ? aggregate.crmBookingByDigits.get(digits) : null;
      const appt = resolveWbahBookingFields(c, bookingCall, crm);
      const booked = isWbahRecordBooked(appt);
      const sentiment = String(c.sentiment ?? "").toLowerCase();

      if (sentiment !== "positive" && !booked) continue;

      seen.add(key);
      if (digits) seen.add(digits);
      const startedIso: string | null = c.started_at ?? null;
      results.push({
        id: c.id,
        full_name: crm?.name ?? c.customer_name ?? "Unknown",
        phone: c.phone ?? null,
        email: null,
        company_name: null,
        status: "qualified",
        pipeline_stage: null,
        effective_stage: booked ? "bookings" : "qualified",
        funding_amount: null,
        monthly_revenue: null,
        sale_amount: null,
        sentiment: (sentiment === "positive" || sentiment === "neutral" || sentiment === "negative"
          ? sentiment
          : "positive") as PipelineLead["sentiment"],
        call_outcome: (c.call_status as string | null) ?? null,
        attempt_count: calls.length > 1 ? calls.length : null,
        interest_level: null,
        last_contacted_at: startedIso,
        created_at: startedIso,
        source: "wbah",
        state_name: null,
        assigned_to: null,
        bookingFailed: false,
        bookingError: null,
        hasBooking: booked,
        hasNotes: notedIds.has(c.id),
        hasDocuments: false,
      });
    }

    // CRM-only booked contacts (no wbah_calls row or phone mismatch).
    for (const b of bookedAll) {
      if (seen.has(b.key)) continue;
      seen.add(b.key);
      results.push({
        id: b.id,
        full_name: b.customer_name ?? "Unknown",
        phone: b.phone ?? null,
        email: null,
        company_name: null,
        status: "qualified",
        pipeline_stage: null,
        effective_stage: "bookings",
        funding_amount: null,
        monthly_revenue: null,
        sale_amount: null,
        sentiment: "positive",
        call_outcome: null,
        attempt_count: null,
        interest_level: null,
        last_contacted_at: null,
        created_at: null,
        source: "wbah",
        state_name: null,
        assigned_to: null,
        bookingFailed: false,
        bookingError: null,
        hasBooking: true,
        hasNotes: notedIds.has(b.id),
        hasDocuments: false,
      });
    }

    results.sort(
      (a, b) =>
        (Date.parse(b.last_contacted_at ?? "") || 0) - (Date.parse(a.last_contacted_at ?? "") || 0),
    );
    console.log(`[WBAH pipeline] leads=${results.length} booked=${bookedAll.length}`);
    return results;
  });
}

/** The leads the board shows this user (same workspace rules and assignment limits). */
export async function loadPipelineLeads(context: {
  supabase: unknown;
  workspaceId: string | null | undefined;
  userId: string;
}): Promise<PipelineLead[]> {
    const { supabase, workspaceId, userId } = context;
    if (!workspaceId) return [];
    const sb = supabase as any;

    // Assigned-records-only roles see only pipeline cards for leads assigned
    // to them (same rule as listLeads).
    const { resolvePermissions } = await import("@/lib/permissions/permissions.server");
    const perms = await resolvePermissions(workspaceId, userId);
    const assignedOnly = perms.assignedRecordsOnly === true;

    // WBAH reads from wbah_calls (its leads table is too large to order).
    const { data: wsRow } = await sb
      .from("workspaces")
      .select("slug")
      .eq("id", workspaceId)
      .maybeSingle();
    if (wsRow?.slug === "webuyanyhouse") {
      // WBAH pipeline rows are derived from wbah_calls, which carry no
      // per-user assignment — fail closed for restricted roles.
      if (assignedOnly) return [];
      return getWbahPipelineLeads(workspaceId);
    }

    // Standard workspaces read the leads table. select("*") avoids the brittle
    // hard-coded column list — a single missing optional column used to make all
    // fallback tiers fail and break the whole page. mapLead reads fields
    // defensively, so unknown/absent columns are simply ignored.
    let leadsQ = sb
      .from("leads")
      .select("*")
      .eq("workspace_id", workspaceId)
      .order("created_at", { ascending: false })
      .limit(1000);
    if (assignedOnly) leadsQ = leadsQ.eq("assigned_to", userId);
    const [r1, indicators] = await Promise.all([
      leadsQ,
      fetchIndicators(sb, workspaceId),
    ]);
    if (r1.error) throw new Error(r1.error.message);
    const { bookedIds, notedIds, docsPhones } = indicators;
    const rows = ((r1.data ?? []) as Array<Record<string, unknown>>).filter((l) =>
      belongsOnSalesPipeline({
        pipeline_stage: (l.pipeline_stage as string | null) ?? null,
        meta: (l.meta as Record<string, unknown> | null) ?? null,
      }),
    );
    const hasPipelineStage = rows.length > 0 && "pipeline_stage" in rows[0];
    return rows.map((l) =>
      mapLead(l, hasPipelineStage, bookedIds, notedIds, docsPhones),
    );
}

