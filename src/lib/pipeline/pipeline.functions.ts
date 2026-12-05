import type { SalesIntake } from "@/lib/leads/sales-intake.shared";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { parseWbahAppointmentIso } from "@/lib/dashboard/wbah-appointment-display";
import {
  findWbahBookingCall,
  isWbahRecordBooked,
  phoneDigits,
  resolveWbahBookingFields,
} from "@/lib/dashboard/wbah-booking-meta";
import { getWbahCallsAggregate } from "@/lib/integrations/webespokeEnterprise/wbah-leads.server";

import {
  PIPELINE_STAGES,
  STAGE_TO_STATUS,
  STATUS_TO_STAGE,
  type PipelineStage,
} from "./pipeline-stages.shared";

export { PIPELINE_STAGES, STAGE_TO_STATUS, STATUS_TO_STAGE, type PipelineStage };

export type PipelineLead = {
  id: string;
  full_name: string | null;
  phone: string | null;
  email: string | null;
  company_name: string | null;
  status: string | null;
  pipeline_stage: PipelineStage | null;
  effective_stage: PipelineStage;
  // real lead fields
  funding_amount: number | null;
  monthly_revenue: number | null;
  sale_amount: number | null;
  sentiment: "positive" | "neutral" | "negative" | null;
  call_outcome: string | null;
  attempt_count: number | null;
  interest_level: "high" | "medium" | "low" | null;
  last_contacted_at: string | null;
  created_at: string | null;
  source: string | null;
  state_name: string | null;
  // Ava web-call booking attempt that FAILED (meta.booking_failed) — surfaced
  // so follow-up-required leads stand out on pipeline/detail surfaces.
  bookingFailed: boolean;
  bookingError: string | null;
  // human sales-agent assignment
  assigned_to: string | null;
  // indicator flags
  hasBooking: boolean;
  hasNotes: boolean;
  hasDocuments: boolean;
  /** Details recorded when the lead was added by hand (Add Lead form). */
  salesIntake?: SalesIntake | null;
  /** The agent created from this lead ("Create agent from this lead"), if any. */
  createdAgentId?: string | null;
};

function normWbahBookingStatus(status: string | null | undefined): string {
  const s = String(status ?? "").toLowerCase();
  if (s === "success" || s === "booked" || s === "confirmed") return "confirmed";
  if (s === "cancelled" || s === "canceled") return "cancelled";
  if (s === "pending") return "pending";
  return s || "confirmed";
}

async function getWbahLeadDetail(leadId: string, phone: string | null, workspaceId: string): Promise<LeadDetail> {
  const empty: LeadDetail = {
    callSummary: null,
    appointmentBooked: false,
    appointmentDate: null,
    appointmentReason: null,
    booking: null,
  };

  const { byPhone, crmBookingByDigits } = await getWbahCallsAggregate(workspaceId);

  if (leadId.startsWith("crm:")) {
    const digits = leadId.slice(4);
    const crm = crmBookingByDigits.get(digits);
    if (!crm || !isWbahRecordBooked(crm)) return empty;
    const appt = resolveWbahBookingFields({}, null, crm);
    const startAt = parseWbahAppointmentIso(appt.appointment_date, appt.appointment_time, appt.calendly_booking_url);
    return {
      callSummary: null,
      appointmentBooked: true,
      appointmentDate: appt.appointment_date ?? null,
      appointmentReason: null,
      booking: {
        id: leadId,
        title: `${crm.name ?? "Contact"} — Appointment`,
        start_at: startAt ?? "",
        end_at: startAt ?? "",
        attendee_name: crm.name ?? null,
        attendee_phone: crm.phone ?? phone,
        attendee_email: null,
        meeting_url: appt.calendly_booking_url ?? null,
        notes: null,
        status: normWbahBookingStatus(appt.booking_status),
      },
    };
  }

  const { data: callRow } = await (supabaseAdmin as any)
    .from("wbah_calls")
    .select(
      "id, workspace_id, customer_name, phone, call_summary, appointment_date, appointment_time, booking_status, calendly_booking_url, agent_name",
    )
    .eq("id", leadId)
    .maybeSingle();
  if (!callRow?.workspace_id) return empty;

  const digits = phoneDigits(callRow.phone ?? phone);
  const key = digits || `id:${leadId}`;
  const calls = byPhone.get(key) ?? [callRow];
  const main = calls[0] ?? callRow;
  const bookingCall = findWbahBookingCall(calls);
  const crm = digits ? crmBookingByDigits.get(digits) : null;
  const appt = resolveWbahBookingFields(main, bookingCall, crm);
  const booked = isWbahRecordBooked(appt);
  const callSummary =
    callRow.call_summary && String(callRow.call_summary).trim()
      ? String(callRow.call_summary).trim()
      : null;

  if (!booked) {
    return { ...empty, callSummary };
  }

  const startAt = parseWbahAppointmentIso(
    appt.appointment_date,
    appt.appointment_time,
    appt.calendly_booking_url,
  );

  return {
    callSummary,
    appointmentBooked: true,
    appointmentDate: appt.appointment_date ?? null,
    appointmentReason: null,
    booking: {
      id: `wbah:${leadId}`,
      title: `${crm?.name ?? callRow.customer_name ?? "Contact"} — Appointment`,
      start_at: startAt ?? "",
      end_at: startAt ?? "",
      attendee_name: crm?.name ?? callRow.customer_name ?? null,
      attendee_phone: callRow.phone ?? phone,
      attendee_email: null,
      meeting_url: appt.calendly_booking_url ?? null,
      notes: null,
      status: normWbahBookingStatus(appt.booking_status),
    },
  };
}

export const getPipelineLeads = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<PipelineLead[]> => {
    // Server-only (cache, admin client): loaded on demand so none of it reaches the browser bundle.
    const { loadPipelineLeads } = await import("./pipeline-leads.server");
    return loadPipelineLeads(context);
  });

// ── Lead detail (call summary + booking) ─────────────────────────────────────
export type LeadBooking = {
  id: string;
  title: string;
  start_at: string;
  end_at: string;
  attendee_name: string | null;
  attendee_phone: string | null;
  attendee_email: string | null;
  meeting_url: string | null;
  notes: string | null;
  status: string;
};

export type LeadDetail = {
  callSummary: string | null;
  appointmentBooked: boolean;
  appointmentDate: string | null;
  appointmentReason: string | null;
  booking: LeadBooking | null;
};

export const getLeadDetail = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator((input) =>
    z
      .object({
        leadId: z.string(),
        phone: z.string().nullable().optional(),
      })
      .parse(input),
  )
  .handler(async ({ context, data }): Promise<LeadDetail> => {
    const { supabase, workspaceId, userId } = context;
    const empty: LeadDetail = {
      callSummary: null,
      appointmentBooked: false,
      appointmentDate: null,
      appointmentReason: null,
      booking: null,
    };
    if (!workspaceId) return empty;
    const sb = supabase as any;

    // Assigned-records-only roles may only read details of their own leads.
    // For those roles the caller-supplied phone is NEVER trusted — it is
    // replaced with the authorized lead's stored phone, otherwise a foreign
    // lead's phone could pull another lead's booking summary (IDOR).
    let effectivePhone: string | null = data.phone ?? null;
    {
      const { resolvePermissions } = await import("@/lib/permissions/permissions.server");
      const perms = await resolvePermissions(workspaceId, userId);
      if (perms.assignedRecordsOnly) {
        const { data: own } = await sb
          .from("leads")
          .select("id, phone")
          .eq("id", data.leadId)
          .eq("workspace_id", workspaceId)
          .eq("assigned_to", userId)
          .maybeSingle();
        if (!own) return empty;
        effectivePhone = (own.phone as string | null) ?? null;
      }
    }

    const { data: wsRow } = await sb
      .from("workspaces")
      .select("slug")
      .eq("id", workspaceId)
      .maybeSingle();
    if (wsRow?.slug === "webuyanyhouse") {
      return getWbahLeadDetail(data.leadId, effectivePhone, workspaceId);
    }

    // Latest call summary for this lead's phone
    let callSummary: string | null = null;
    let appointmentBooked = false;
    let appointmentDate: string | null = null;
    let appointmentReason: string | null = null;

    if (effectivePhone) {
      const { data: sd } = await sb
        .from("booking_summaries")
        .select("summary, appointment_booked, appointment_date, appointment_reason")
        .eq("workspace_id", workspaceId)
        .eq("customer_phone", effectivePhone)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (sd) {
        callSummary = (sd.summary as string | null) ?? null;
        appointmentBooked = Boolean(sd.appointment_booked);
        appointmentDate = (sd.appointment_date as string | null) ?? null;
        appointmentReason = (sd.appointment_reason as string | null) ?? null;
      }
    }

    // Most recent calendar booking for this lead
    const { data: bd } = await sb
      .from("calendar_bookings")
      .select(
        "id, title, start_at, end_at, attendee_name, attendee_phone, attendee_email, meeting_url, notes, status",
      )
      .eq("workspace_id", workspaceId)
      .eq("lead_id", data.leadId)
      .order("start_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    return {
      callSummary,
      appointmentBooked,
      appointmentDate,
      appointmentReason,
      booking: (bd as LeadBooking | null) ?? null,
    };
  });

export const setSaleDoneAmount = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) =>
    z.object({ leadId: z.string(), amount: z.number().nonnegative() }).parse(input),
  )
  .handler(async ({ context, data }) => {
    const { supabase, workspaceId, userId } = context;
    if (!workspaceId) throw new Error("No workspace");
    const sb = supabase as any;
    // Assigned-records-only roles may only mutate their own leads.
    const { resolvePermissions } = await import("@/lib/permissions/permissions.server");
    const perms = await resolvePermissions(workspaceId, userId);
    if (perms.assignedRecordsOnly) {
      const { data: own } = await sb
        .from("leads")
        .select("id")
        .eq("id", data.leadId)
        .eq("workspace_id", workspaceId)
        .eq("assigned_to", userId)
        .maybeSingle();
      if (!own) throw new Error("You can only update leads assigned to you.");
    }
    const { error } = await sb
      .from("leads")
      .update({ sale_amount: data.amount, updated_at: new Date().toISOString() })
      .eq("id", data.leadId)
      .eq("workspace_id", workspaceId);
    if (error) {
      const isMissingCol =
        String(error.message).toLowerCase().includes("sale_amount") ||
        String(error.code) === "42703";
      if (!isMissingCol) throw new Error(error.message);
      // Column not yet migrated — persist in meta JSON as fallback
      const { data: row } = await sb
        .from("leads")
        .select("meta")
        .eq("id", data.leadId)
        .eq("workspace_id", workspaceId)
        .maybeSingle();
      const newMeta = { ...(row?.meta ?? {}), sale_amount: data.amount };
      const { error: metaErr } = await sb
        .from("leads")
        .update({ meta: newMeta, updated_at: new Date().toISOString() })
        .eq("id", data.leadId)
        .eq("workspace_id", workspaceId);
      if (metaErr) throw new Error(metaErr.message);
    }
    return { ok: true };
  });

export const setLeadPipelineStage = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) =>
    z.object({ leadId: z.string(), stage: z.string() }).parse(input),
  )
  .handler(async ({ context, data }) => {
    const { supabase, workspaceId, userId } = context;
    if (!workspaceId) throw new Error("No workspace");
    const sb = supabase as any;
    // Assigned-records-only roles may only move their own leads.
    const { resolvePermissions } = await import("@/lib/permissions/permissions.server");
    const perms = await resolvePermissions(workspaceId, userId);
    if (perms.assignedRecordsOnly) {
      const { data: own } = await sb
        .from("leads")
        .select("id")
        .eq("id", data.leadId)
        .eq("workspace_id", workspaceId)
        .eq("assigned_to", userId)
        .maybeSingle();
      if (!own) throw new Error("You can only update leads assigned to you.");
    }
    const stage = data.stage as PipelineStage;
    const newStatus = STAGE_TO_STATUS[stage] ?? "need_to_call";
    const { error } = await sb
      .from("leads")
      .update({
        pipeline_stage: stage,
        status: newStatus,
        updated_at: new Date().toISOString(),
      })
      .eq("id", data.leadId)
      .eq("workspace_id", workspaceId);
    if (error) {
      const isMissingCol =
        String(error.message).toLowerCase().includes("pipeline_stage") ||
        String(error.code) === "42703";
      if (!isMissingCol) throw new Error(error.message);
      // pipeline_stage column not yet migrated — still update status so the
      // leads section reflects the move (e.g. "Don't Call" → do_not_call)
      const { error: statusErr } = await sb
        .from("leads")
        .update({ status: newStatus, updated_at: new Date().toISOString() })
        .eq("id", data.leadId)
        .eq("workspace_id", workspaceId);
      if (statusErr) throw new Error(statusErr.message);
    }
    return { ok: true };
  });
