/**
 * Open a saved agent in the builder: load its flow, settings and variables into the builder store,
 * restore its engine, and go to /builder. Shared by My Agents and "Create agent from this lead".
 */
import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";

import { getMyAgent } from "@/lib/agents/agents.functions";
import { useBuilderStore } from "@/lib/builder/store";
import type { BuilderSettings } from "@/lib/builder/types";

export function useOpenAgentInBuilder() {
  const navigate = useNavigate();
  const fetchAgent = useServerFn(getMyAgent);
  const [loadingId, setLoadingId] = useState<string | null>(null);

  async function open(id: string) {
    setLoadingId(id);
    try {
      const row = await fetchAgent({ data: { id } });
      if (!row) throw new Error("Agent not found");
      const flow = (row.flow_data ?? {}) as { nodes?: unknown; edges?: unknown };
      const nodes = Array.isArray(flow.nodes) ? flow.nodes : [];
      const edges = Array.isArray(flow.edges) ? flow.edges : [];
      const settings = (row.settings ?? {}) as Record<string, unknown>;
      const variables = Array.isArray(row.variables) ? row.variables : [];
      useBuilderStore.getState().loadFlow({
        nodes: nodes as never,
        edges: edges as never,
        settings: settings as never,
        variables: variables as never,
        agentRowId: row.id,
        // Saves send this back, so an older copy can't overwrite a newer one.
        agentVersion: (row as { updated_at?: string | null }).updated_at ?? null,
      });
      // Explicitly restore voice provider fields so the builder sidebar
      // always shows the engine card that was saved, not the previous
      // session's value or the localStorage default.
      // IMPORTANT: also derive and set deploymentMode from vp so that stale
      // deploymentMode values persisted in localStorage from a previous session
      // cannot contaminate this agent.  resolveDeploymentMode() checks
      // deploymentMode FIRST, so if it's wrong the engine resolves incorrectly
      // and extractOpenAIParams throws "called on a RETELL definition".
      const rowAny = row as unknown as Record<string, unknown>;
      const vp =
        (settings.voiceProvider as BuilderSettings["voiceProvider"] | undefined) ??
        (rowAny.voice_provider as BuilderSettings["voiceProvider"] | undefined) ??
        "RETELL";
      const savedMode = settings.deploymentMode as BuilderSettings["deploymentMode"] | undefined;
      const derivedDeploymentMode =
        savedMode === "WEBEE_NATIVE" ||
        savedMode === "ELEVENLABS_NATIVE" ||
        savedMode === "OPENAI_NATIVE" ||
        savedMode === "CLAUDE_NATIVE" ||
        savedMode === "GEMINI_NATIVE" ||
        savedMode === "RETELL"
          ? savedMode
          : vp === "OPENAI_REALTIME"
            ? "OPENAI_NATIVE"
            : "RETELL";
      useBuilderStore.getState().setSettings({
        voiceProvider: vp,
        deploymentMode: derivedDeploymentMode,
        openaiVoice:
          (settings.openaiVoice as BuilderSettings["openaiVoice"] | undefined) ?? "alloy",
        openaiReasoningEffort:
          (settings.openaiReasoningEffort as BuilderSettings["openaiReasoningEffort"] | undefined) ??
          "low",
      });
      if (row.retell_agent_id) {
        useBuilderStore.getState().setSettings({ agentId: row.retell_agent_id });
      }
      toast.dismiss("agent-changed-elsewhere");
      toast.success("Agent loaded", { description: row.name });
      navigate({ to: "/builder", search: { new: undefined } });
    } catch (e) {
      toast.error("Failed to load agent", { description: (e as Error).message });
    } finally {
      setLoadingId(null);
    }
  }

  return { open, loadingId };
}
