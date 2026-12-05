import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { Database } from "@/integrations/supabase/types";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { createVoiceProviderWithFallback } from "@/lib/providers/voice/factory";
import { goLiveAgentService, saveAgentPhoneNumberService } from "@/lib/agents/agent-golive.server";
import { resolveOrCreateWorkspaceSubaccount } from "@/lib/telephony/twilio-credentials.server";

type Json = Database["public"]["Tables"]["agents"]["Row"]["flow_data"];

export type AgentGoLiveType = "receptionist" | "lead_generation" | "client_qualification";

export interface AgentRow {
  id: string;
  retell_agent_id: string | null;
  name: string;
  flow_data: Json;
  settings: Json;
  variables: Json;
  cost_seconds: number;
  updated_at: string;
  created_at: string;
}

/** True when an agent has been soft-archived (hidden from all agent listings). */
function isArchivedAgent(settings: unknown): boolean {
  return (settings as Record<string, unknown> | null)?.archived === true;
}

/** List the signed-in user's saved agents. */
/** Prefix on the error a save gets when the agent changed since this copy was loaded. */
export const AGENT_CHANGED_ELSEWHERE = "[agent-changed-elsewhere]";

export const listMyAgents = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase } = context;
    const { data, error } = await supabase
      .from("agents")
      .select("id, retell_agent_id, name, cost_seconds, settings, updated_at, created_at, inbound_phone_number")
      .order("updated_at", { ascending: false });
    if (error) throw new Error(error.message);
    return ((data ?? []) as any[]).filter((r) => !isArchivedAgent(r.settings)) as Array<{
      id: string;
      retell_agent_id: string | null;
      name: string;
      cost_seconds: number;
      settings: Json;
      updated_at: string;
      created_at: string;
      inbound_phone_number: string | null;
    }>;
  });

/**
 * Return every agent in the workspace with id, name, retell_agent_id and
 * settings — used on the Data page so all agents appear in dropdowns
 * regardless of live/draft status.
 */
export const listAllWorkspaceAgents = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase } = context;
    const { data, error } = await supabase
      .from("agents")
      .select("id, retell_agent_id, name, settings")
      .order("updated_at", { ascending: false });
    if (error) throw new Error(error.message);
    return ((data ?? []) as any[]).filter((r) => !isArchivedAgent(r.settings)) as Array<{
      id: string;
      retell_agent_id: string | null;
      name: string;
      settings: Json;
    }>;
  });

/**
 * List only agents that have been pushed live via "Go Live" with
 * lead_generation or client_qualification flow type — used on the
 * Data / CSV page so only call-capable agents appear in selectors.
 */
export const listLiveAgents = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase } = context;
    const { data, error } = await supabase
      .from("agents")
      .select("id, retell_agent_id, name, settings")
      .order("updated_at", { ascending: false });
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as Array<{
      id: string;
      retell_agent_id: string | null;
      name: string;
      settings: Json;
    }>;
    return rows.filter((r) => {
      const s = (r.settings ?? {}) as Record<string, unknown>;
      return s.isLive === true && s.archived !== true;
    });
  });

/** Return ALL live agents for the dashboard (all flow types). */
export const getWorkspaceAgents = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase } = context;
    const { data, error } = await supabase
      .from("agents")
      .select("id, name, settings, inbound_phone_number, retell_agent_id, created_at")
      .order("created_at", { ascending: false });
    if (error) throw new Error(error.message);
    return (data ?? [])
      .filter((r: any) => !isArchivedAgent(r.settings))
      .map((r: any) => {
        const s = (r.settings ?? {}) as Record<string, unknown>;
        return {
          id:         r.id as string,
          name:       r.name as string,
          agentType:  (s.dashboardAgentType as string | undefined) ?? "receptionist",
          phoneNumber: (s.phoneNumber as string | undefined) ?? (r.inbound_phone_number as string | null) ?? null,
          isLive:     s.isLive === true,
          isDeployed: !!(s.deployedRetellAgentId || r.retell_agent_id),
          retellAgentId: (s.deployedRetellAgentId as string | undefined) ?? (r.retell_agent_id as string | null) ?? null,
        };
      });
  });

export const getDashboardLiveAgents = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase } = context;
    const { data, error } = await supabase
      .from("agents")
      .select("id, name, settings, updated_at, inbound_phone_number, retell_agent_id")
      .order("updated_at", { ascending: false });
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as Array<{
      id: string;
      name: string;
      settings: Json;
      updated_at: string;
      inbound_phone_number: string | null;
      retell_agent_id: string | null;
    }>;

    type DashAgent = {
      id: string;
      name: string;
      agentType: string;
      phoneNumber: string | null;
      liveAt: string | null;
      deployedRetellAgentId: string | null;
      defaultForLeads: boolean;
      /** True when this entry was matched via the local row's deployed (live)
       *  Retell agent rather than its builder-draft retell_agent_id. Used only
       *  to pick the best entry when collapsing duplicates; stripped before return. */
      matchedByDeployed?: boolean;
    };

    const rowToDashAgent = (r: (typeof rows)[0]): DashAgent => {
      const s = (r.settings ?? {}) as Record<string, unknown>;
      const phoneNumber =
        (s.phoneNumber as string | undefined) ??
        (r.inbound_phone_number ?? null);
      return {
        id: r.id,
        name: r.name,
        agentType: (s.dashboardAgentType as string | undefined) ?? "receptionist",
        phoneNumber,
        liveAt: (s.liveAt as string | undefined) ?? null,
        deployedRetellAgentId: (s.deployedRetellAgentId as string | undefined) ?? null,
        defaultForLeads: s.defaultForLeads === true,
      };
    };

    const localLive: DashAgent[] = rows
      .filter((r) => {
        const s = (r.settings ?? {}) as Record<string, unknown>;
        return s.isLive === true && s.archived !== true;
      })
      .map(rowToDashAgent);

    // If this workspace has a Retell API key, pull agents directly from Retell
    // and show them all as live (used for workspaces like webuyanyhouse where
    // agents are managed in the client's own Retell workspace).
    if (!context.workspaceId) return localLive;

    const { data: ws } = await supabaseAdmin
      .from("workspace_settings")
      .select("retell_workspace_id")
      .eq("workspace_id", context.workspaceId)
      .maybeSingle();

    const wsKey = (ws?.retell_workspace_id as string | undefined)?.trim();
    if (!wsKey?.startsWith("key_")) return localLive;

    // Fetch agents and phone numbers from the client's Retell workspace in parallel.
    let retellAgentList: Array<{ agent_id: string; agent_name: string }> = [];
    const phoneMap: Record<string, string> = {}; // agent_id -> phone number

    try {
      const { listRetellAgents, listRetellPhoneNumbers } = await import(
        "@/lib/providers/retell/list.server"
      );
      const [agentsResp, phonesResp] = await Promise.allSettled([
        listRetellAgents(wsKey),
        listRetellPhoneNumbers(wsKey),
      ]);

      if (agentsResp.status === "fulfilled" && Array.isArray(agentsResp.value)) {
        retellAgentList = (agentsResp.value as Array<Record<string, unknown>>).map((a) => ({
          agent_id: String(a.agent_id ?? ""),
          agent_name: String(a.agent_name ?? a.agent_id ?? "Agent"),
        })).filter((a) => a.agent_id);
      } else if (agentsResp.status === "rejected") {
        console.warn("[dashboard] list-agents from Retell failed", agentsResp.reason);
      }

      if (phonesResp.status === "fulfilled" && Array.isArray(phonesResp.value)) {
        for (const pn of phonesResp.value as Array<Record<string, unknown>>) {
          const inboundArr = pn.inbound_agents as Array<{ agent_id?: string }> | undefined;
          const agentId =
            (Array.isArray(inboundArr) ? inboundArr[0]?.agent_id : undefined) ??
            (pn.inbound_agent_id as string | undefined);
          const phone = pn.phone_number as string | undefined;
          if (agentId && phone) phoneMap[agentId] = phone;
        }
      }
    } catch (e) {
      console.warn("[dashboard] Retell workspace agent fetch failed", e);
      return localLive;
    }

    // Retell's /list-agents can return the same agent_id multiple times (one
    // row per published version). Collapse to unique agent_ids so a single
    // deployed agent doesn't appear many times in the dashboard.
    {
      const seen = new Set<string>();
      retellAgentList = retellAgentList.filter((a) => {
        if (seen.has(a.agent_id)) return false;
        seen.add(a.agent_id);
        return true;
      });
    }

    if (retellAgentList.length === 0) return localLive;

    // Build lookup maps from local DB for deduplication and metadata reuse.
    const localByDeployedId = new Map<string, DashAgent>();
    for (const a of localLive) {
      if (a.deployedRetellAgentId) localByDeployedId.set(a.deployedRetellAgentId, a);
    }
    const localByRetellAgentId = new Map<string, (typeof rows)[0]>();
    for (const r of rows) {
      if (r.retell_agent_id) localByRetellAgentId.set(r.retell_agent_id, r);
    }

    // Map Retell agents → dashboard shape.
    // Only include agents that already have a matching local DB row —
    // new agents built in this workspace use the standard isLive flag instead.
    const retellMapped: DashAgent[] = retellAgentList
      .filter((ra) => localByDeployedId.has(ra.agent_id) || localByRetellAgentId.has(ra.agent_id))
      .map((ra) => {
        const localLiveMatch = localByDeployedId.get(ra.agent_id);
        const localRow = localByRetellAgentId.get(ra.agent_id);

        const agentType = localLiveMatch?.agentType
          ?? (localRow ? ((localRow.settings as Record<string, unknown>)?.dashboardAgentType as string | undefined) : undefined)
          ?? "receptionist";

        const liveAt = localLiveMatch?.liveAt ?? null;

        // Phone: Retell phone numbers take precedence (most accurate source of truth).
        const phoneNumber =
          phoneMap[ra.agent_id] ??
          localLiveMatch?.phoneNumber ??
          localRow?.inbound_phone_number ??
          null;

        const defaultForLeads = localLiveMatch?.defaultForLeads
          ?? (localRow ? ((localRow.settings as Record<string, unknown>)?.defaultForLeads === true) : false);

        return {
          id: (localLiveMatch?.id ?? localRow?.id)!,
          name: ra.agent_name,
          agentType,
          phoneNumber,
          liveAt,
          deployedRetellAgentId: ra.agent_id,
          defaultForLeads,
          matchedByDeployed: !!localLiveMatch,
        };
      });

    // Include any local live agents not covered by the Retell list.
    const retellIds = new Set(retellAgentList.map((a) => a.agent_id));
    const localOnly = localLive.filter(
      (a) => !a.deployedRetellAgentId || !retellIds.has(a.deployedRetellAgentId),
    );

    // A single local agent can surface through several channels — its deployed
    // (live) Retell agent, its builder-draft retell_agent_id, and the local-only
    // fallback — so the combined list can contain multiple entries that all share
    // the same local `id`. Since the dashboard uses that id as the Select value,
    // duplicates render as many identical, all-"selected" rows. Collapse to one
    // entry per id, preferring the deployed match (correct live name/phone), then
    // any Retell-mapped entry, then the local-only fallback.
    const priority = (a: DashAgent): number =>
      a.matchedByDeployed ? 2 : retellIds.has(a.deployedRetellAgentId ?? "") ? 1 : 0;
    const byId = new Map<string, DashAgent>();
    for (const a of [...retellMapped, ...localOnly]) {
      const existing = byId.get(a.id);
      if (!existing || priority(a) > priority(existing)) byId.set(a.id, a);
    }
    return [...byId.values()].map(({ matchedByDeployed: _drop, ...rest }) => rest);
  });

/** Load a specific agent by row id. */
export const getMyAgent = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { id: string }) => input)
  .handler(async ({ context, data }) => {
    const { supabase } = context;
    const { data: row, error } = await supabase
      .from("agents")
      .select("*")
      .eq("id", data.id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return row as AgentRow | null;
  });

/** Look up an existing row by Retell agent ID (so reloading by ID restores cost history). */
export const getMyAgentByRetellId = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { retellAgentId: string }) => input)
  .handler(async ({ context, data }) => {
    const { supabase } = context;
    const { data: row, error } = await supabase
      .from("agents")
      .select("*")
      .eq("retell_agent_id", data.retellAgentId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return row as AgentRow | null;
  });

/**
 * Create or update an agent row. If `id` is supplied, update; otherwise insert.
 * Returns the persisted row id.
 */
// ---------------------------------------------------------------------------
// OpenAI Realtime schema compiler
// Converts canvas function nodes into the tool-calling format expected by
// the OpenAI Realtime API (gpt-realtime-2).  Only runs when voice_provider
// is explicitly "OPENAI_REALTIME" — the Retell path is completely untouched.
// ---------------------------------------------------------------------------

function toSnakeCase(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

interface OpenAITool {
  type: "function";
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, never>;
    required: never[];
  };
}

interface OpenAISchema {
  tools: OpenAITool[];
  voice: string;
  reasoning_effort: string;
}

function compileOpenAISchema(
  nodes: Array<{ data?: Record<string, unknown> }>,
  settingsObj: Record<string, unknown>,
): OpenAISchema {
  const tools: OpenAITool[] = [];
  for (const node of nodes) {
    const d = node.data ?? {};
    if (d.kind !== "function") continue;
    const rawName = (d.toolName as string | undefined) || (d.label as string | undefined) || "tool";
    const rawDesc =
      (d.toolDescription as string | undefined) ||
      (d.dialogue as string | undefined) ||
      "";
    tools.push({
      type: "function",
      name: toSnakeCase(rawName) || "tool",
      description: rawDesc.length > 1024 ? `${rawDesc.slice(0, 1021)}…` : rawDesc,
      parameters: { type: "object", properties: {}, required: [] },
    });
  }
  return {
    tools,
    voice: (settingsObj.openaiVoice as string | undefined) ?? "alloy",
    reasoning_effort: (settingsObj.openaiReasoningEffort as string | undefined) ?? "low",
  };
}

export const upsertMyAgent = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: {
      id?: string;
      retellAgentId?: string | null;
      name: string;
      flowData: Json;
      settings: Json;
      variables: Json;
      costSeconds?: number;
      /** The `updated_at` this copy was loaded from; a newer saved version makes the save refuse. */
      expectedUpdatedAt?: string | null;
    }) => input,
  )
  .handler(async ({ context, data }) => {
    const { supabase, userId, workspaceId } = context;
    if (!workspaceId) throw new Error("No active workspace");

    // Don't let an old copy overwrite a newer one: a builder tab left open (or a flow restored from
    // browser storage) used to auto-save over changes made since — elsewhere, or by another person.
    if (data.id && data.expectedUpdatedAt) {
      const { data: current } = await supabase.from("agents").select("updated_at").eq("id", data.id).maybeSingle();
      const saved = current?.updated_at ? Date.parse(current.updated_at as string) : NaN;
      const expected = Date.parse(data.expectedUpdatedAt);
      if (Number.isFinite(saved) && Number.isFinite(expected) && saved > expected + 1000) {
        throw new Error(
          `${AGENT_CHANGED_ELSEWHERE} This agent was changed somewhere else after you opened it. Reload it to get the latest version — saving now would overwrite those changes.`,
        );
      }
    }

    // If voice_provider is OPENAI_REALTIME, compile function nodes into the
    // OpenAI Realtime tool-calling schema and store it in settings.openaiSchema.
    // The Retell path (default) is completely unchanged.
    const settingsObj = (data.settings ?? {}) as Record<string, unknown>;
    const compiledSettings: Record<string, unknown> =
      settingsObj.voiceProvider === "OPENAI_REALTIME"
        ? {
            ...settingsObj,
            openaiSchema: compileOpenAISchema(
              ((data.flowData as Record<string, unknown>)?.nodes as Array<{
                data?: Record<string, unknown>;
              }>) ?? [],
              settingsObj,
            ),
          }
        : settingsObj;

    // An agent id belongs to one agent (unique per user: agents_user_id_retell_agent_id_key). When
    // another of this user's agents already holds the id sent with this one, it was carried over
    // from that agent — keep this agent's own id rather than fail the save (or take the other's).
    let retellAgentId = data.retellAgentId ?? null;
    let settingsToSave = compiledSettings;
    if (data.id && retellAgentId) {
      const { data: holder } = await supabase
        .from("agents")
        .select("id")
        .eq("user_id", userId)
        .eq("retell_agent_id", retellAgentId)
        .neq("id", data.id)
        .limit(1)
        .maybeSingle();
      if (holder) {
        const { data: own } = await supabase
          .from("agents")
          .select("retell_agent_id")
          .eq("id", data.id)
          .maybeSingle();
        retellAgentId = (own?.retell_agent_id as string | null | undefined) ?? null;
        const { agentId: _foreign, ...rest } = compiledSettings;
        settingsToSave = retellAgentId ? { ...rest, agentId: retellAgentId } : rest;
      }
    }

    const base = {
      user_id: userId,
      workspace_id: workspaceId,
      retell_agent_id: retellAgentId,
      name: data.name,
      flow_data: data.flowData,
      settings: settingsToSave as Json,
      variables: data.variables,
      ...(typeof data.costSeconds === "number" ? { cost_seconds: data.costSeconds } : {}),
    };

    let savedId: string | null = null;
    let savedAt: string | null = null;
    if (data.id) {
      const { data: row, error } = await supabase
        .from("agents")
        .update(base)
        .eq("id", data.id)
        .select("id, updated_at")
        .maybeSingle();
      if (error) throw new Error(error.message);
      // No row matched: the builder is holding an id this database doesn't have (or can't show this
      // user) — e.g. a flow kept in the browser from another Supabase project. Save it as a new
      // agent below instead of reporting a save that wrote nothing.
      savedId = (row?.id as string) ?? null;
      savedAt = (row?.updated_at as string | undefined) ?? null;
    }
    if (!savedId) {
      // Before inserting, check for an existing row with the same Retell agent ID
      // to prevent duplicate rows when the builder store loses its currentAgentRowId.
      let existingId: string | null = null;
      if (retellAgentId) {
        const { data: existing } = await supabase
          .from("agents")
          .select("id")
          .eq("retell_agent_id", retellAgentId)
          .eq("workspace_id", workspaceId)
          .maybeSingle();
        existingId = (existing?.id as string) ?? null;
      }
      if (existingId) {
        const { data: row, error } = await supabase
          .from("agents")
          .update(base)
          .eq("id", existingId)
          .select("id, updated_at")
          .maybeSingle();
        if (error) throw new Error(error.message);
        savedId = (row?.id as string) ?? existingId;
        savedAt = (row?.updated_at as string | undefined) ?? null;
      } else {
        // Brand-new agent — enforce the package's agent limit.
        const { requireResourceCapacity } = await import("@/lib/packages/entitlements.server");
        await requireResourceCapacity(workspaceId, "agents");
        const { data: row, error } = await supabase
          .from("agents")
          .insert(base)
          .select("id, updated_at")
          .maybeSingle();
        if (error) throw new Error(error.message);
        savedId = row!.id as string;
        savedAt = (row?.updated_at as string | undefined) ?? null;
      }
    }

    return { id: savedId as string, retellAgentId, updatedAt: savedAt };
  });

/** Add seconds to an agent's cost counter (atomic-ish increment via read-modify-write). */
export const addAgentCallSeconds = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { id: string; seconds: number }) => input)
  .handler(async ({ context, data }) => {
    const { supabase } = context;
    const { data: cur, error: readErr } = await supabase
      .from("agents")
      .select("cost_seconds")
      .eq("id", data.id)
      .maybeSingle();
    if (readErr) throw new Error(readErr.message);
    const next = (cur?.cost_seconds ?? 0) + Math.max(0, Math.floor(data.seconds));
    const { error } = await supabase
      .from("agents")
      .update({ cost_seconds: next })
      .eq("id", data.id);
    if (error) throw new Error(error.message);
    return { costSeconds: next };
  });

export const deleteMyAgent = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { id: string }) => input)
  .handler(async ({ context, data }) => {
    const { supabase } = context;
    const { error } = await supabase.from("agents").delete().eq("id", data.id);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

/**
 * Save Cal.com credentials (API key) onto a specific agent's settings JSON.
 * Stored per-agent so each deployed agent can have its own calendar.
 */
export const saveAgentCalcom = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: { id: string; calcomApiKey: string | null; calcomEventTypeId?: string | null }) =>
      input,
  )
  .handler(async ({ context, data }) => {
    const { supabase } = context;
    const { data: row, error: readErr } = await supabase
      .from("agents")
      .select("settings, workspace_id")
      .eq("id", data.id)
      .maybeSingle();
    if (readErr) throw new Error(readErr.message);
    const settings = ((row?.settings ?? {}) as Record<string, unknown>) || {};
    const next = {
      ...settings,
      calcom: data.calcomApiKey
        ? {
            apiKey: data.calcomApiKey,
            eventTypeId: data.calcomEventTypeId ?? null,
            connectedAt: new Date().toISOString(),
          }
        : null,
    };
    const { error } = await supabase.from("agents").update({ settings: next }).eq("id", data.id);
    if (error) throw new Error(error.message);

    // Sync to workspace_settings so the builder deploy function can find the key
    // and automatically attach booking tools when the agent is deployed.
    if (row?.workspace_id) {
      if (data.calcomApiKey) {
        const wsData: { workspace_id: string; calcom_api_key: string; default_event_type_id?: number } = {
          workspace_id: row.workspace_id,
          calcom_api_key: data.calcomApiKey,
        };
        // Cal.com event type ids are integers; the column is too.
        const eventTypeId = Number(data.calcomEventTypeId);
        if (data.calcomEventTypeId && Number.isFinite(eventTypeId)) {
          wsData.default_event_type_id = eventTypeId;
        }
        await supabase
          .from("workspace_settings")
          .upsert(wsData, { onConflict: "workspace_id" });
      } else {
        // Disconnecting — clear workspace key too
        await supabase
          .from("workspace_settings")
          .update({ calcom_api_key: null, default_event_type_id: null })
          .eq("workspace_id", row.workspace_id);
      }
    }

    return { ok: true };
  });

/** Verify a Cal.com API key and return the user's event types for the dropdown. */
export const fetchCalcomEventTypes = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { apiKey: string }) => input)
  .handler(async ({ data }) => {
    const { listEventTypes } = await import("@/lib/calendar/calcom.server");
    try {
      const eventTypes = await listEventTypes(data.apiKey.trim());
      return {
        ok: true as const,
        eventTypes: eventTypes.map((e) => ({ id: e.id, title: e.title, length: e.length, slug: e.slug })),
        error: null as string | null,
      };
    } catch (e) {
      return {
        ok: false as const,
        eventTypes: [] as { id: number; title: string; length: number; slug: string }[],
        error: (e as Error).message,
      };
    }
  });

/** Save the deployed phone number onto an agent's settings JSON. */
export const saveAgentPhoneNumber = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { id: string; phoneNumber: string | null }) => input)
  .handler(async ({ context, data }) => {
    return saveAgentPhoneNumberService({ supabase: context.supabase, ...data });
  });

/**
 * Save the cloned/deployed Retell agent ID onto an agent's settings JSON so
 * phone numbers + production traffic point at the deployed copy, not the
 * dev/builder copy.
 */
export const saveAgentDeployedRetellId = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: { id: string; deployedRetellAgentId: string; deployedConversationFlowId?: string }) =>
      input,
  )
  .handler(async ({ context, data }) => {
    const { supabase } = context;
    const { data: row, error: readErr } = await supabase
      .from("agents")
      .select("settings")
      .eq("id", data.id)
      .maybeSingle();
    if (readErr) throw new Error(readErr.message);
    const settings = ((row?.settings ?? {}) as Record<string, unknown>) || {};
    const next = {
      ...settings,
      deployedRetellAgentId: data.deployedRetellAgentId,
      deployedConversationFlowId: data.deployedConversationFlowId ?? null,
      deployedAt: new Date().toISOString(),
    };
    const { error } = await supabase.from("agents").update({ settings: next }).eq("id", data.id);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

/**
 * Push an agent to the external Spark Orchestrate dashboard. Called from
 * the "Go Live" button — only fully deployed + phone-connected agents
 * should ever be synced. The agent_type is selected by the user.
 */
export const goLiveAgent = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { id: string; agentType: AgentGoLiveType }) => input)
  .handler(async ({ context, data }) => {
    return goLiveAgentService({
      supabase: context.supabase,
      userId: context.userId,
      workspaceId: context.workspaceId,
      ...data,
    });
  });

/**
 * Resolve the WEBEE-managed Twilio Subaccount credentials for a workspace's
 * OpenAI Realtime number operations — throws with a clear error if
 * unavailable. Extracted from the three handlers below so it's directly
 * testable without invoking their surrounding createServerFn/middleware
 * chain (this codebase has no test harness for that yet).
 */
export async function resolveWorkspaceTwilioCredentials(
  sb: Parameters<typeof resolveOrCreateWorkspaceSubaccount>[0],
  workspaceId: string | null | undefined,
): Promise<{ accountSid: string; authToken: string }> {
  if (!workspaceId) throw new Error("No workspace context available.");
  return resolveOrCreateWorkspaceSubaccount(sb, workspaceId);
}

/**
 * Same as resolveWorkspaceTwilioCredentials, but never throws — returns
 * { ok: false } instead, for callers (listTwilioPhoneNumbers) that need to
 * degrade gracefully (e.g. render an empty/"not configured" list) rather
 * than fail the whole request.
 */
export async function tryResolveWorkspaceTwilioCredentials(
  sb: Parameters<typeof resolveOrCreateWorkspaceSubaccount>[0],
  workspaceId: string | null | undefined,
): Promise<{ ok: true; accountSid: string; authToken: string } | { ok: false }> {
  try {
    const creds = await resolveWorkspaceTwilioCredentials(sb, workspaceId);
    return { ok: true, ...creds };
  } catch {
    return { ok: false };
  }
}

/**
 * Update an agent's voice engine provider and atomically flip the Twilio
 * inbound webhook URL on the attached phone number.
 */
export const setAgentVoiceProvider = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { id: string; provider: "RETELL" | "OPENAI_REALTIME" }) => input)
  .handler(async ({ context, data }) => {
    const { supabase } = context;
    const sb = supabase as any;

    const { data: agent, error: agentErr } = await sb
      .from("agents")
      .select("inbound_phone_number, settings, workspace_id")
      .eq("id", data.id)
      .maybeSingle();
    if (agentErr) throw new Error(agentErr.message);
    if (!agent) throw new Error("Agent not found");

    // Persist voice provider in the settings JSON (no schema migration required)
    const settings = ((agent.settings ?? {}) as Record<string, unknown>);
    const nextSettings = { ...settings, voiceProvider: data.provider };
    const { error: updateErr } = await sb
      .from("agents")
      .update({ settings: nextSettings })
      .eq("id", data.id);
    if (updateErr) throw new Error(updateErr.message);

    const phoneNumber =
      (agent.inbound_phone_number as string | null) ??
      (settings.phoneNumber as string | null) ??
      null;

    // Twilio webhook flip — wrapped in try-catch so telephony errors NEVER
    // crash the primary backend or affect other users (spec §2 isolation rule).
    let twilioWarning: string | null = null;
    if (phoneNumber && agent.workspace_id) {
      try {
        const { data: ws } = await sb
          .from("workspace_settings")
          .select("retell_workspace_id")
          .eq("workspace_id", agent.workspace_id)
          .maybeSingle();

        const { accountSid: twilioSid, authToken: twilioToken } =
          await resolveWorkspaceTwilioCredentials(supabaseAdmin, agent.workspace_id);

        const Twilio = (await import("twilio")).default;
        const client = Twilio(twilioSid, twilioToken);

        const numbers = await client.incomingPhoneNumbers.list({ phoneNumber });
        const numRecord = numbers[0];
        if (!numRecord) {
          throw new Error(
            `Phone number ${phoneNumber} was not found in your Twilio account.`,
          );
        }

        let voiceUrl: string;
        if (data.provider === "RETELL") {
          // Revert exactly to the production Retell webhook — no guessing
          const retellKey =
            (ws?.retell_workspace_id as string | null) ??
            process.env.RETELL_API_KEY ??
            "";
          if (!retellKey) {
            throw new Error(
              "Retell API key not configured — set it in workspace settings.",
            );
          }
          voiceUrl = `https://api.retellai.com/twilio-voice-webhook/${retellKey}`;
        } else {
          // OpenAI Realtime — only activated when explicitly chosen
          const baseUrl =
            process.env.OPENAI_REALTIME_INBOUND_URL ??
            (ws as any)?.openai_realtime_inbound_url ??
            "";
          if (!baseUrl) {
            throw new Error(
              "OpenAI Realtime inbound URL not configured. Set OPENAI_REALTIME_INBOUND_URL in your environment.",
            );
          }
          // Must match the real route (src/routes/api/public/telephony/inbound.ts).
          // This previously pointed at /api/telephony/inbound-call, which has
          // never existed, so switching a number to the in-house engine silently
          // made every inbound call fail.
          voiceUrl = `${baseUrl.replace(/\/$/, "")}/api/public/telephony/inbound`;
        }

        await client.incomingPhoneNumbers(numRecord.sid).update({ voiceUrl });
      } catch (twilioErr: unknown) {
        // Capture the error as a non-fatal warning — the DB record was already
        // saved successfully; the caller can surface this to the user.
        twilioWarning =
          twilioErr instanceof Error
            ? twilioErr.message
            : "Twilio webhook update failed for an unknown reason.";
        console.warn("[VoiceProvider] Twilio flip failed (non-fatal):", twilioWarning);
      }
    }

    return { ok: true, twilioWarning };
  });

// ---------------------------------------------------------------------------
// HyperStream Engine — browser test-call support via OpenAI Realtime WebRTC
// Creates an ephemeral session token that the browser exchanges directly with
// the OpenAI Realtime API (no server relay needed after this point).
// ---------------------------------------------------------------------------

export const createOpenAIRealtimeSession = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { agentRowId: string }) => input)
  .handler(async ({ context, data }) => {
    const { supabase } = context;

    // Resolve the workspace ID first so we can look up per-workspace credentials.
    const workspaceId = context.workspaceId ?? "";

    // Prefer a workspace-specific OpenAI key from provider_settings (enables
    // per-client credential isolation so the connection test and runtime call
    // always use the same key).  Fall back to the platform OPENAI_API_KEY for
    // workspaces that haven't configured a custom key yet.
    const { data: voiceSetting } = await (supabase as any)
      .from("provider_settings")
      .select("credentials")
      .eq("workspace_id", workspaceId)
      .eq("provider_category", "voice")
      .eq("provider_name", "openai")
      .eq("status", "connected")
      .maybeSingle();
    const wsApiKey: string | undefined =
      (voiceSetting as any)?.credentials?.apiKey || undefined;
    const platformKey = process.env.OPENAI_API_KEY;
    if (!wsApiKey && !platformKey) {
      throw new Error(
        "OpenAI API key not configured. Set OPENAI_API_KEY on the server or add a workspace key in Settings → Providers.",
      );
    }
    const resolvedApiKey = wsApiKey || platformKey!;

    // Load the agent row to get the compiled openaiSchema and flow.
    const { data: agent, error } = await supabase
      .from("agents")
      .select("flow_data, settings, variables")
      .eq("id", data.agentRowId)
      .maybeSingle();
    if (error || !agent) throw new Error(error?.message ?? "Agent not found");

    const settings = (agent.settings ?? {}) as Record<string, unknown>;
    const schema = (settings.openaiSchema ?? {}) as {
      voice?: string;
      tools?: unknown[];
      reasoning_effort?: string;
    };

    // Compile the full conversation flow into a single OpenAI Realtime prompt
    // (global prompt + greeting + every reachable step and its transitions),
    // mirroring the builder test-call path so the deployed agent follows the
    // user's actual script rather than just the start node's dialogue.
    const flowData = (agent.flow_data ?? {}) as Record<string, unknown>;
    const { compileRealtimePrompt } = await import(
      "@/lib/builder/compile-realtime-prompt"
    );
    const compiled = compileRealtimePrompt(
      (flowData.nodes ?? []) as never,
      (flowData.edges ?? []) as never,
      settings as never,
      (agent.variables ?? settings.variables ?? flowData.variables ?? []) as never,
    ).trim();
    const instructions =
      compiled ||
      "You are a helpful AI voice agent. Assist callers professionally and efficiently.";

    const model = "gpt-realtime";
    const voice = schema.voice ?? "alloy";

    // Route voice session creation through the provider framework.
    // Injects the resolved API key so the adapter uses the same credential that
    // was validated during the "Test Connection" flow in Settings → Providers.
    const voiceProvider = createVoiceProviderWithFallback(
      "openai",
      null,
      workspaceId,
      { apiKey: resolvedApiKey },
    );
    const sessionResult = await voiceProvider.createSession({
      agentRowId: data.agentRowId,
      compiledPrompt: instructions,
      additionalConfig: { model, voice },
    });
    if (!sessionResult.clientSecret) throw new Error("Voice provider returned no client secret");

    return { clientSecret: sessionResult.clientSecret, model, voice };
  });

/** Buy a Twilio phone number directly (used for OpenAI Realtime agents). */
export const buyTwilioPhoneNumber = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (input: { areaCode?: number; tollFree?: boolean; nickname?: string; countryCode?: string }) => input,
  )
  .handler(async ({ data, context }) => {
    const { accountSid: sid, authToken: token } =
      await resolveWorkspaceTwilioCredentials(supabaseAdmin, context.workspaceId);

    const Twilio = (await import("twilio")).default;
    const client = Twilio(sid, token);

    const countryCode = data.countryCode ?? "US";
    let available: Array<{ phoneNumber: string }>;
    if (data.tollFree) {
      available = (await client.availablePhoneNumbers(countryCode).tollFree.list({ limit: 1 })) as Array<{ phoneNumber: string }>;
    } else {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const listOpts: any = { limit: 1 };
      if (data.areaCode && countryCode === "US") listOpts.areaCode = data.areaCode;
      available = (await client.availablePhoneNumbers(countryCode).local.list(listOpts)) as Array<{ phoneNumber: string }>;
    }

    if (!available.length) {
      throw new Error(
        "No available numbers found. Try a different area code or switch to toll-free.",
      );
    }

    const purchased = await client.incomingPhoneNumbers.create({
      phoneNumber: available[0].phoneNumber,
      ...(data.nickname ? { friendlyName: data.nickname } : {}),
    });

    return {
      phoneNumber: purchased.phoneNumber as string,
      nickname: (purchased.friendlyName ?? "") as string,
    };
  });

/** List Twilio phone numbers owned by this workspace (for OpenAI Realtime agents). */
export const listTwilioPhoneNumbers = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: Record<string, never> | undefined) => input ?? {})
  .handler(async ({ context }) => {
    // Preserves the old "not configured" contract: this previously meant no
    // BYOK credentials were entered; now it means WEBEE-managed subaccount
    // resolution itself failed (e.g. WEBEE's master Twilio account isn't
    // configured in this environment) — same non-throwing shape either way.
    const resolved = await tryResolveWorkspaceTwilioCredentials(supabaseAdmin, context.workspaceId);
    if (!resolved.ok) {
      return {
        configured: false,
        numbers: [] as Array<{ phoneNumber: string; nickname: string; inboundAgentId: string | null }>,
      };
    }
    const { accountSid: sid, authToken: token } = resolved;

    const Twilio = (await import("twilio")).default;
    const client = Twilio(sid, token);
    const numbers = await client.incomingPhoneNumbers.list({ limit: 100 });
    return {
      configured: true,
      numbers: numbers.map((n) => ({
        phoneNumber: n.phoneNumber as string,
        nickname: (n.friendlyName ?? "") as string,
        inboundAgentId: null as string | null,
      })),
    };
  });
