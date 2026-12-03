/**
 * Sends HexMail follow-up campaigns. Run by the 5-minute background job
 * (/api/public/campaign-executor).
 *
 * Campaigns, steps and enrollments were saved by the Follow-Up Centre, but nothing ever sent them.
 * Each tick, for every active campaign:
 *   1. enrols leads in the campaign's chosen statuses (if any were chosen);
 *   2. for each active enrollment, decides what is due (`decideEnrollment`) and sends it through
 *      the same path as a manual "send template" (workspace sender → platform default), logged
 *      in lead_email_log with trigger "campaign";
 *   3. finishes enrollments whose sequence is done, whose lead left the statuses, whose campaign
 *      has ended, or whose address has unsubscribed.
 *
 * An enrollment is claimed (its day advanced) before anything is sent, so two overlapping runs
 * cannot both send it. A send that fails is handed back for the next tick, up to
 * MAX_SEND_FAILURES a day, then the step is skipped.
 *
 * Only email actions send for now; SMS, WhatsApp, AI call and task steps are skipped and logged.
 */
import { randomBytes } from "node:crypto";

import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { sendTemplateEmailToLeadCore } from "@/lib/lead-gen/lead-email.server";

import {
  audienceStatuses,
  campaignEnded,
  decideEnrollment,
  inSendWindow,
  type ScheduleConfig,
  type ScheduleStep,
} from "./campaign-schedule.shared";

/** Enrollments looked at per campaign per tick. The rest wait for the next tick. */
const ENROLLMENTS_PER_CAMPAIGN = 200;
/** Leads enrolled per campaign per tick by status. */
const AUTO_ENROL_PER_TICK = 500;
/** Failed sends of one step in a day before it is skipped. */
const MAX_SEND_FAILURES = 3;

type Sb = any;

export interface CampaignTickResult {
  campaigns: number;
  enrolled: number;
  sent: number;
  failed: number;
  finished: number;
  skippedActions: number;
  errors: string[];
}

/** The public site, for the unsubscribe link. Null when none is configured. */
export function publicSiteUrl(env: Record<string, string | undefined> = process.env): string | null {
  const base = (env.PUBLIC_BASE_URL || env.PUBLIC_APP_URL || env.VITE_PUBLIC_APP_URL || env.APP_URL || "").trim();
  return base ? base.replace(/\/+$/, "") : null;
}

/** The address's unsubscribe token (one per address, shared with every other email we send). */
async function unsubscribeToken(sb: Sb, email: string): Promise<string | null> {
  const address = email.trim().toLowerCase();
  const { data: existing } = await sb
    .from("email_unsubscribe_tokens")
    .select("token")
    .eq("email", address)
    .maybeSingle();
  if (existing?.token) return existing.token as string;
  const token = randomBytes(24).toString("hex");
  const { error } = await sb.from("email_unsubscribe_tokens").insert({ token, email: address });
  if (!error) return token;
  // Created by a parallel send in the meantime.
  const { data: again } = await sb
    .from("email_unsubscribe_tokens")
    .select("token")
    .eq("email", address)
    .maybeSingle();
  return (again?.token as string | undefined) ?? null;
}

async function suppressedAmong(sb: Sb, emails: string[]): Promise<Set<string>> {
  const wanted = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  if (wanted.length === 0) return new Set();
  const { data } = await sb.from("suppressed_emails").select("email").in("email", wanted);
  return new Set(((data ?? []) as Array<{ email: string }>).map((r) => r.email.toLowerCase()));
}

async function failuresToday(sb: Sb, leadId: string, templateIds: string[], now: Date): Promise<number> {
  if (templateIds.length === 0) return 0;
  const since = new Date(now.getTime() - 24 * 3_600_000).toISOString();
  const { count } = await sb
    .from("lead_email_log")
    .select("id", { count: "exact", head: true })
    .eq("lead_id", leadId)
    .eq("trigger", "campaign")
    .eq("status", "failed")
    .in("template_id", templateIds)
    .gte("created_at", since);
  return count ?? 0;
}

async function setEnrollment(sb: Sb, id: string, patch: Record<string, unknown>): Promise<void> {
  await sb
    .from("hexmail_campaign_enrollments")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", id);
}

async function enrolByStatus(sb: Sb, campaign: { id: string; workspace_id: string }, statuses: string[]): Promise<number> {
  const { data: leads } = await sb
    .from("leads")
    .select("id")
    .eq("workspace_id", campaign.workspace_id)
    .in("status", statuses)
    .not("email", "is", null)
    .limit(AUTO_ENROL_PER_TICK);
  const rows = ((leads ?? []) as Array<{ id: string }>).map((l) => ({
    workspace_id: campaign.workspace_id,
    campaign_id: campaign.id,
    lead_id: l.id,
    status: "active",
    current_day: 1,
  }));
  if (rows.length === 0) return 0;
  // Never re-enrol: a lead who finished, unsubscribed or was removed keeps that status.
  const { data, error } = await sb
    .from("hexmail_campaign_enrollments")
    .upsert(rows, { onConflict: "campaign_id,lead_id", ignoreDuplicates: true })
    .select("id");
  if (error) throw new Error(`enrol: ${error.message}`);
  return (data ?? []).length;
}

export async function runHexmailCampaignTick(
  opts: { sb?: Sb; now?: Date; send?: typeof sendTemplateEmailToLeadCore; env?: Record<string, string | undefined> } = {},
): Promise<CampaignTickResult> {
  const sb = opts.sb ?? supabaseAdmin;
  const now = opts.now ?? new Date();
  const send = opts.send ?? sendTemplateEmailToLeadCore;
  const site = publicSiteUrl(opts.env);
  const out: CampaignTickResult = { campaigns: 0, enrolled: 0, sent: 0, failed: 0, finished: 0, skippedActions: 0, errors: [] };

  const { data: campaigns, error } = await sb
    .from("hexmail_campaigns")
    .select("id, workspace_id, name, config")
    .eq("status", "active");
  if (error) {
    out.errors.push(`campaigns: ${error.message}`);
    return out;
  }

  for (const campaign of (campaigns ?? []) as Array<{ id: string; workspace_id: string; name: string; config: ScheduleConfig | null }>) {
    out.campaigns++;
    const config = (campaign.config ?? {}) as ScheduleConfig;
    try {
      if (campaignEnded(config, now)) {
        const { data: done } = await sb
          .from("hexmail_campaign_enrollments")
          .update({ status: "completed", updated_at: now.toISOString() })
          .eq("campaign_id", campaign.id)
          .eq("status", "active")
          .select("id");
        out.finished += (done ?? []).length;
        continue;
      }
      if (!inSendWindow(config, now)) continue;
      if (!site) {
        // Every campaign email carries an unsubscribe link, which needs the public address.
        out.errors.push(`${campaign.name}: PUBLIC_BASE_URL is not set — needed for the unsubscribe link`);
        continue;
      }

      const statuses = audienceStatuses(config);
      if (statuses.length > 0) out.enrolled += await enrolByStatus(sb, campaign, statuses);

      const { data: stepRows } = await sb
        .from("hexmail_campaign_steps")
        .select("day_number, actions")
        .eq("campaign_id", campaign.id);
      const steps: ScheduleStep[] = ((stepRows ?? []) as Array<{ day_number: number; actions: unknown }>).map((s) => ({
        day_number: s.day_number,
        actions: Array.isArray(s.actions) ? (s.actions as ScheduleStep["actions"]) : [],
      }));

      const { data: enrollments } = await sb
        .from("hexmail_campaign_enrollments")
        .select("id, lead_id, enrolled_at, current_day, last_executed, leads(id, full_name, email, phone, company_name, status)")
        .eq("campaign_id", campaign.id)
        .eq("status", "active")
        .order("last_executed", { ascending: true, nullsFirst: true })
        .limit(ENROLLMENTS_PER_CAMPAIGN);
      const list = (enrollments ?? []) as Array<{
        id: string;
        lead_id: string;
        enrolled_at: string;
        current_day: number;
        last_executed: string | null;
        leads: { id: string; full_name: string | null; email: string | null; phone: string | null; company_name: string | null; status: string | null } | null;
      }>;
      const suppressed = await suppressedAmong(sb, list.map((e) => e.leads?.email ?? ""));

      for (const e of list) {
        const lead = e.leads;
        const email = lead?.email?.trim() ?? "";
        if (!lead || !email) continue; // waits until the lead has an address
        if (suppressed.has(email.toLowerCase())) {
          await setEnrollment(sb, e.id, { status: "cancelled" });
          out.finished++;
          continue;
        }

        const decision = decideEnrollment({
          steps,
          config,
          enrolledAt: e.enrolled_at,
          currentDay: e.current_day,
          lastExecuted: e.last_executed,
          leadStatus: lead.status,
          now,
        });
        if (decision.kind === "wait") continue;
        if (decision.kind === "finish") {
          await setEnrollment(sb, e.id, { status: "completed" });
          out.finished++;
          continue;
        }

        // Claim: only the run that moves the day forward from what it read sends this step.
        let claim = sb
          .from("hexmail_campaign_enrollments")
          .update({ current_day: decision.nextDay, last_executed: now.toISOString(), updated_at: now.toISOString() })
          .eq("id", e.id)
          .eq("status", "active")
          .eq("current_day", e.current_day);
        claim = e.last_executed ? claim.eq("last_executed", e.last_executed) : claim.is("last_executed", null);
        const { data: claimed } = await claim.select("id");
        if (!claimed || claimed.length === 0) continue;

        if (decision.unsupported.length > 0) {
          out.skippedActions += decision.unsupported.length;
          console.log(`[hexmail-campaigns] ${campaign.name}: skipped ${decision.unsupported.join(", ")} (only email sends for now)`);
        }

        let sentHere = 0;
        let failedHere = 0;
        if (decision.templateIds.length > 0) {
          const token = await unsubscribeToken(sb, email);
          const unsubscribeUrl = token ? `${site}/unsubscribe?token=${token}` : null;
          if (!unsubscribeUrl) {
            failedHere++;
          } else {
            for (const templateId of decision.templateIds) {
              const result = await send(sb, {
                workspaceId: campaign.workspace_id,
                leadId: lead.id,
                templateId,
                lead: { full_name: lead.full_name, email, phone: lead.phone, company_name: lead.company_name },
                trigger: "campaign",
                unsubscribeUrl,
              });
              if (result.success) {
                out.sent++;
                sentHere++;
              } else {
                out.failed++;
                failedHere++;
              }
            }
          }
        }

        // Nothing went out: hand the step back for the next tick, a few times a day at most. If any
        // of it went out, move on — retrying would send that email twice.
        if (
          failedHere > 0 &&
          sentHere === 0 &&
          (await failuresToday(sb, lead.id, decision.templateIds, now)) < MAX_SEND_FAILURES
        ) {
          await setEnrollment(sb, e.id, { current_day: e.current_day, last_executed: e.last_executed });
          continue;
        }
        if (decision.last) {
          await setEnrollment(sb, e.id, { status: "completed" });
          out.finished++;
        }
      }
    } catch (err) {
      out.errors.push(`${campaign.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}
