/**
 * A web form submission → a lead in the sales pipeline.
 *
 * The lead's name, email, phone and company come from the fields the form marks with `leadField`,
 * then from the link's recipient. An existing lead with the same email or phone is updated (empty
 * columns filled, nothing overwritten, stage left alone) rather than duplicated. Either way the full
 * answers go on the lead as a note, so they show in the lead drawer and its interaction history.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { STAGE_TO_STATUS, isPipelineStage } from "@/lib/pipeline/pipeline-stages.shared";

import { answersAsText, type FormField, type FormValues, type LeadField } from "./client-forms.shared";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = () => supabaseAdmin as any;

export interface LeadFromForm {
  full_name: string | null;
  email: string | null;
  phone: string | null;
  company_name: string | null;
}

/** The lead columns this submission fills: mapped fields first, then who the link was sent to. */
export function leadFromSubmission(
  fields: FormField[],
  values: FormValues,
  recipient: { name?: string | null; email?: string | null; company?: string | null },
): LeadFromForm {
  const mapped: Partial<Record<LeadField, string>> = {};
  for (const f of fields) {
    const v = values[f.name];
    if (f.leadField && typeof v === "string" && v.trim() && !mapped[f.leadField]) mapped[f.leadField] = v.trim();
  }
  const clean = (v: string | null | undefined) => (v && v.trim() ? v.trim() : null);
  return {
    full_name: clean(mapped.full_name) ?? clean(recipient.name),
    email: clean(mapped.email)?.toLowerCase() ?? clean(recipient.email)?.toLowerCase() ?? null,
    phone: clean(mapped.phone),
    company_name: clean(mapped.company_name) ?? clean(recipient.company),
  };
}

async function findExisting(workspaceId: string, lead: LeadFromForm): Promise<Record<string, any> | null> {
  if (lead.email) {
    const { data } = await db()
      .from("leads")
      .select("id, full_name, email, phone, company_name")
      .eq("workspace_id", workspaceId)
      // Case-insensitive exact match: "_" and "%" are LIKE wildcards and common in addresses.
      .ilike("email", lead.email.replace(/[\\%_]/g, (m) => `\\${m}`))
      .limit(1)
      .maybeSingle();
    if (data) return data;
  }
  const digits = (lead.phone ?? "").replace(/\D/g, "");
  if (digits.length >= 7) {
    const { data } = await db()
      .from("leads")
      .select("id, full_name, email, phone, company_name")
      .eq("workspace_id", workspaceId)
      .ilike("phone", `%${digits.slice(-10)}`)
      .limit(1)
      .maybeSingle();
    if (data) return data;
  }
  return null;
}

/** Create or update the lead for a submission; returns its id. */
export async function addSubmissionToPipeline(input: {
  workspaceId: string;
  formName: string;
  fields: FormField[];
  values: FormValues;
  stage?: string | null;
  recipient: { name?: string | null; email?: string | null; company?: string | null };
}): Promise<string | null> {
  const lead = leadFromSubmission(input.fields, input.values, input.recipient);
  if (!lead.email && !lead.phone && !lead.full_name) return null;
  const stage = isPipelineStage(input.stage) ? input.stage : "lead";
  const now = new Date().toISOString();

  let leadId: string;
  const existing = await findExisting(input.workspaceId, lead);
  if (existing) {
    leadId = existing.id as string;
    const fill: Record<string, unknown> = {};
    for (const key of ["full_name", "email", "phone", "company_name"] as const) {
      if (lead[key] && !existing[key]) fill[key] = lead[key];
    }
    if (Object.keys(fill).length) {
      await db().from("leads").update({ ...fill, updated_at: now }).eq("id", leadId);
    }
  } else {
    const { data, error } = await db()
      .from("leads")
      .insert({
        workspace_id: input.workspaceId,
        full_name: lead.full_name ?? lead.company_name ?? lead.email ?? lead.phone,
        email: lead.email,
        phone: lead.phone ?? "",
        company_name: lead.company_name,
        status: STAGE_TO_STATUS[stage],
        pipeline_stage: stage,
        source: "custom_form",
        lead_origin: "client_form",
        origin_provider: "Client Forms",
        source_detail: input.formName,
        meta: { client_form: input.formName, client_form_submitted_at: now },
      })
      .select("id")
      .single();
    if (error || !data) throw new Error(error?.message ?? "lead not created");
    leadId = data.id as string;
  }

  const answers = answersAsText(input.fields, input.values);
  await db().from("entity_notes").insert({
    workspace_id: input.workspaceId,
    entity_type: "lead",
    entity_id: leadId,
    body: `${input.formName} — submitted ${new Date(now).toUTCString().slice(5, 22)} UTC\n\n${answers}`.slice(0, 20_000),
    created_by: null,
  });
  return leadId;
}
