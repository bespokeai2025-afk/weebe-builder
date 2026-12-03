import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { jsonResult } from "@/lib/server-fn-json.shared";

export type ActionType =
  | "email"
  | "whatsapp"
  | "sms"
  | "ai_call"
  | "task"
  | "notification"
  | "pipeline_update"
  | "tag_assignment";

export interface CampaignAction {
  id: string;
  type: ActionType;
  template_id: string | null;
  notes: string;
  config: Record<string, unknown>;
}

export interface CampaignStep {
  id?: string;
  day_number: number;
  actions: CampaignAction[];
}

export interface CampaignConfig {
  template_id?: string | null;
  target_statuses?: string[];
  start_date?: string | null;
  end_date?: string | null;
  execution_time?: string | null;
  timezone?: string | null;
  frequency?: "daily" | "custom_interval";
  interval_days?: number;
}

export interface HexmailCampaign {
  id: string;
  workspace_id: string;
  name: string;
  description: string | null;
  status: "draft" | "active" | "paused" | "archived";
  config: CampaignConfig;
  created_at: string;
  updated_at: string;
  steps?: CampaignStep[];
}

const actionSchema = z.object({
  id: z.string(),
  type: z.enum([
    "email","whatsapp","sms","ai_call","task","notification","pipeline_update","tag_assignment",
  ]),
  template_id: z.string().nullable(),
  notes: z.string(),
  config: z.record(z.unknown()),
});

const stepSchema = z.object({
  day_number: z.number().int().positive(),
  actions: z.array(actionSchema),
});

export const listHexmailCampaigns = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) =>
    z.object({
      includeArchived: z.boolean().optional(),
      includeSteps:    z.boolean().optional(),
    }).parse(input),
  )
  .handler(jsonResult(async ({ context, data }) => {
    const { supabase, workspaceId } = context;
    if (!workspaceId) throw new Error("No active workspace");
    const sb = supabase as any;
    let q = sb
      .from("hexmail_campaigns")
      .select("*")
      .eq("workspace_id", workspaceId)
      .order("created_at", { ascending: false });
    if (!data.includeArchived) q = q.neq("status", "archived");
    const { data: rows, error } = await q;
    if (error) throw new Error(error.message);
    const campaigns = (rows ?? []) as HexmailCampaign[];

    if (!data.includeSteps) return campaigns;

    // Attach steps for each campaign (used by campaign picker)
    const ids = campaigns.map((c) => c.id);
    if (ids.length === 0) return campaigns;
    const { data: stepRows, error: se } = await sb
      .from("hexmail_campaign_steps")
      .select("*")
      .in("campaign_id", ids)
      .order("day_number", { ascending: true });
    if (se) throw new Error(se.message);
    const stepsByCampaign: Record<string, CampaignStep[]> = {};
    for (const s of stepRows ?? []) {
      if (!stepsByCampaign[s.campaign_id]) stepsByCampaign[s.campaign_id] = [];
      stepsByCampaign[s.campaign_id].push(s);
    }
    return campaigns.map((c) => ({ ...c, steps: stepsByCampaign[c.id] ?? [] }));
  }));

export const getHexmailCampaignWithSteps = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) => z.object({ id: z.string() }).parse(input))
  .handler(jsonResult(async ({ context, data }) => {
    const { supabase, workspaceId } = context;
    if (!workspaceId) throw new Error("No active workspace");
    const sb = supabase as any;
    const { data: campaign, error: ce } = await sb
      .from("hexmail_campaigns")
      .select("*")
      .eq("id", data.id)
      .eq("workspace_id", workspaceId)
      .single();
    if (ce || !campaign) throw new Error("Campaign not found");
    const { data: steps, error: se } = await sb
      .from("hexmail_campaign_steps")
      .select("*")
      .eq("campaign_id", data.id)
      .order("day_number", { ascending: true });
    if (se) throw new Error(se.message);
    return { ...campaign, steps: (steps ?? []) } as HexmailCampaign;
  }));

const configSchema = z
  .object({
    template_id: z.string().nullable().optional(),
    target_statuses: z.array(z.string()).optional(),
    start_date: z.string().nullable().optional(),
    end_date: z.string().nullable().optional(),
    execution_time: z.string().nullable().optional(),
    timezone: z.string().nullable().optional(),
    frequency: z.enum(["daily", "custom_interval"]).optional(),
    interval_days: z.number().int().positive().optional(),
  })
  .optional();

export const saveHexmailCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) =>
    z
      .object({
        id: z.string().optional(),
        name: z.string().min(1),
        description: z.string().optional().nullable(),
        status: z.enum(["draft", "active", "paused", "archived"]).optional(),
        config: configSchema,
        steps: z.array(stepSchema),
      })
      .parse(input),
  )
  .handler(async ({ context, data }) => {
    const { supabase, workspaceId } = context;
    if (!workspaceId) throw new Error("No active workspace");
    const sb = supabase as any;
    const now = new Date().toISOString();

    let campaignId = data.id;

    if (campaignId) {
      // The visual builder saves only the name and the days. Leave out what it did not send: this
      // used to set every edited campaign back to draft and wipe its dates, send time and audience.
      const { error } = await sb
        .from("hexmail_campaigns")
        .update({
          name: data.name,
          ...(data.description !== undefined ? { description: data.description ?? null } : {}),
          ...(data.status !== undefined ? { status: data.status } : {}),
          ...(data.config !== undefined ? { config: data.config } : {}),
          updated_at: now,
        })
        .eq("id", campaignId)
        .eq("workspace_id", workspaceId);
      if (error) throw new Error(error.message);
    } else {
      const { data: row, error } = await sb
        .from("hexmail_campaigns")
        .insert({
          workspace_id: workspaceId,
          name: data.name,
          description: data.description ?? null,
          status: data.status ?? "draft",
          config: data.config ?? {},
        })
        .select("id")
        .single();
      if (error) throw new Error(error.message);
      campaignId = row.id as string;
    }

    await sb.from("hexmail_campaign_steps").delete().eq("campaign_id", campaignId);

    if (data.steps.length > 0) {
      const stepRows = data.steps.map((s) => ({
        campaign_id: campaignId,
        day_number: s.day_number,
        actions: s.actions,
      }));
      const { error: stepErr } = await sb.from("hexmail_campaign_steps").insert(stepRows);
      if (stepErr) throw new Error(stepErr.message);
    }

    return { id: campaignId as string };
  });

export const updateHexmailCampaignStatus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) =>
    z
      .object({
        id: z.string(),
        status: z.enum(["draft", "active", "paused", "archived"]),
      })
      .parse(input),
  )
  .handler(async ({ context, data }) => {
    const { supabase, workspaceId } = context;
    if (!workspaceId) throw new Error("No active workspace");
    const sb = supabase as any;
    const { error } = await sb
      .from("hexmail_campaigns")
      .update({ status: data.status, updated_at: new Date().toISOString() })
      .eq("id", data.id)
      .eq("workspace_id", workspaceId);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

/**
 * Renames a campaign, leaving its steps alone.
 *
 * Separate from saveHexmailCampaign because that one deletes and reinserts every step from its
 * payload — calling it just to change a name would wipe the campaign's schedule.
 */
export const renameHexmailCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) =>
    z
      .object({
        id: z.string(),
        name: z.string().trim().min(1, "Give the campaign a name").max(120),
        description: z.string().trim().max(500).optional().nullable(),
      })
      .parse(input),
  )
  .handler(async ({ context, data }) => {
    const { supabase, workspaceId } = context;
    if (!workspaceId) throw new Error("No active workspace");
    const sb = supabase as any;
    const patch: Record<string, unknown> = { name: data.name, updated_at: new Date().toISOString() };
    // Only touch the description when the caller actually sent one, so renaming
    // from the list does not blank a description written in the builder.
    if (data.description !== undefined) patch.description = data.description || null;
    const { error } = await sb
      .from("hexmail_campaigns")
      .update(patch)
      .eq("id", data.id)
      .eq("workspace_id", workspaceId);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

export const deleteHexmailCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) => z.object({ id: z.string() }).parse(input))
  .handler(async ({ context, data }) => {
    const { supabase, workspaceId } = context;
    if (!workspaceId) throw new Error("No active workspace");
    const sb = supabase as any;
    const { error } = await sb
      .from("hexmail_campaigns")
      .delete()
      .eq("id", data.id)
      .eq("workspace_id", workspaceId);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

export const enrollLeadInCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) =>
    z.object({
      leadId:     z.string().uuid(),
      campaignId: z.string().uuid(),
      notes:      z.string().optional(),
    }).parse(input),
  )
  .handler(async ({ context, data }) => {
    const { supabase, workspaceId } = context;
    if (!workspaceId) throw new Error("No active workspace");
    const sb = supabase as any;
    const { data: row, error } = await sb
      .from("hexmail_campaign_enrollments")
      .upsert(
        {
          workspace_id: workspaceId,
          campaign_id:  data.campaignId,
          lead_id:      data.leadId,
          status:       "active",
          current_day:  1,
          enrolled_at:  new Date().toISOString(),
          notes:        data.notes ?? null,
          updated_at:   new Date().toISOString(),
        },
        { onConflict: "campaign_id,lead_id" },
      )
      .select("id")
      .single();
    if (error) {
      if (error.message?.includes("does not exist")) {
        throw new Error("MIGRATION_NEEDED: hexmail_campaign_enrollments table missing");
      }
      throw new Error(error.message);
    }
    return { id: row.id as string };
  });

export const listLeadEnrollments = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) => z.object({ leadId: z.string().uuid() }).parse(input))
  .handler(async ({ context, data }) => {
    const { supabase, workspaceId } = context;
    if (!workspaceId) throw new Error("No active workspace");
    const sb = supabase as any;
    const { data: rows, error } = await sb
      .from("hexmail_campaign_enrollments")
      .select("*, hexmail_campaigns(id, name, status)")
      .eq("workspace_id", workspaceId)
      .eq("lead_id", data.leadId)
      .order("enrolled_at", { ascending: false });
    if (error) {
      if (error.message?.includes("does not exist")) return [];
      throw new Error(error.message);
    }
    return rows ?? [];
  });
