/**
 * Build a runnable conversation-graph VM for a call.
 *
 * Bridges storage (an `agents` row) and the VM, and is the one place that decides
 * whether a call can be driven by the graph at all. When an agent has no
 * executable flow this returns null. WEBEE Native then fails the call rather than
 * flattening the graph into a single prompt — that fallback is what made agents
 * skip steps.
 *
 * Relative imports only — this module is reachable from vite.config.ts.
 */

import { resolveRoutingMode } from "../graph/route-reply.shared";
import type { LlmPurpose, LlmUsage } from "../usage-meter.shared";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ConversationVm } from "../graph/vm";
import { createOpenAiVmLlm } from "../graph/llm";
import { createTracedVmLlm } from "../graph/traced-llm";
import { createVmHooks } from "../graph/tools";
import { loadFlowFromAgent, mergeRuntimeVariables } from "../graph/load";
import { calcomPresetNodes, withCalcomTools, type CalcomDefaults } from "../graph/calcom-tools.shared";
import { alignFlowModelsToEngine } from "../graph/flow-models.shared";
import { buildKnowledgeBaseSection, type KbDocLike } from "../../builder/knowledge-base-prompt.shared";
import type { ConversationFlow, VariableValue } from "../graph/types";
import { buildLanguageLockInstruction } from "../language-lock.shared";
import { resolveCallVoiceId } from "../call-voice-profile.shared";
import { resolveSpeechTemperature } from "../speech-temperature.shared";
import {
  resolveWebeeClassifierModel,
  resolveWebeeOpenAiClassifierModel,
  resolveWebeeLlmProvider,
  resolveWebeeSpeechModel,
  resolveWebeeStrongClassifierModel,
} from "../webee-native.shared";

export interface GraphRuntime {
  vm: ConversationVm;
  voiceId: string;
  /** Text model resolved from agent settings, for cost attribution. */
  model: string;
  warnings: string[];
  /**
   * The stored agent behind this call, when there is one. Null for builder test
   * calls that pass an unsaved flow, which have nothing to report against.
   */
  agent: { id: string; name: string | null; workspaceId: string | null } | null;
  /** Agent settings, so callers can read post-call analysis config. */
  settings: Record<string, unknown>;
  /**
   * The agent's `variables` column — the Post-Call Data Retrieval fields as edited in the
   * builder. Separate from `settings` because that is where the builder saves them.
   */
  analysisVariables: unknown;
}

export interface BuildGraphRuntimeOptions {
  apiKey: string;
  logPrefix: string;
  /** Load the flow from storage. */
  agentId?: string | null;
  supabase?: SupabaseClient | null;
  /** Pre-exported flow, used by builder test calls before the agent is saved. */
  flow?: unknown;
  settings?: Record<string, unknown> | null;
  variables?: Record<string, VariableValue>;
  /** Web test calls override inbound `start_speaker: user` so the agent greets first. */
  startSpeaker?: "agent" | "user";
  sendSms?(message: string, variables: Record<string, VariableValue>): Promise<boolean>;
  /** Tokens each LLM request used, and what for — the call's cost meter. */
  onLlmUsage?: (usage: LlmUsage, purpose: LlmPurpose) => void;
}

function applyStartSpeaker(flow: ConversationFlow, speaker?: "agent" | "user"): ConversationFlow {
  if (speaker !== "agent" && speaker !== "user") return flow;
  const startId = String(flow.start_node_id ?? "").trim();
  const nodes = Array.isArray(flow.nodes) ? flow.nodes : [];
  // Forcing "agent" here exists for exactly one reason — instant feedback on a web test call. A
  // separate `begin_after_user_silence_ms` (flow- or start-node-level) is an unrelated setting
  // that still applies whenever the flow isn't user-first, so leaving it in place meant the
  // override successfully made the agent speak first, then still sat through the full configured
  // delay (3.2s on at least one real agent) before actually doing so — indistinguishable from a
  // stuck call to whoever is testing. Clearing it only for this forced-agent override keeps a real
  // inbound call's own configured delay untouched.
  const clearBeginSilence = speaker === "agent" ? { begin_after_user_silence_ms: undefined } : {};
  return {
    ...flow,
    start_speaker: speaker,
    ...clearBeginSilence,
    nodes: nodes.map((node, index) => {
      const id = String((node as { id?: string }).id ?? "");
      const isStart = (startId && id === startId) || (!startId && index === 0);
      return isStart ? { ...node, start_speaker: speaker, ...clearBeginSilence } : node;
    }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasNodes(flow: unknown): flow is ConversationFlow {
  return isRecord(flow) && Array.isArray(flow.nodes) && flow.nodes.length > 0;
}

/**
 * Assemble the VM for a call, or null when there is no graph to run.
 */
export async function buildGraphRuntime(
  options: BuildGraphRuntimeOptions,
): Promise<GraphRuntime | null> {
  const { apiKey, logPrefix } = options;
  const warnings: string[] = [];

  const providedFlow: ConversationFlow | null = hasNodes(options.flow) ? options.flow : null;
  let flow: ConversationFlow | null = providedFlow;
  let settings: Record<string, unknown> = isRecord(options.settings) ? options.settings : {};
  let variables: Record<string, VariableValue> = { ...(options.variables ?? {}) };
  let agent: GraphRuntime["agent"] = null;
  let analysisVariables: unknown = null;

  let variableNames: string[] = [];
  let builderNodes: unknown[] = [];

  // The agent row is loaded whenever there is one, even when the caller supplied
  // its own flow: a builder test call wants to run the flow currently on screen
  // but still be reported against the saved agent. Skipping the read there would
  // silently disable transcript persistence and post-call analysis for exactly
  // the calls being used to validate them.
  if (options.agentId && options.supabase) {
    const { data, error } = await options.supabase
      .from("agents")
      .select("flow_data, settings, name, workspace_id, variables")
      .eq("id", options.agentId)
      .maybeSingle();
    if (error) {
      console.warn(`${logPrefix} could not load agent ${options.agentId}: ${error.message}`);
      if (!providedFlow) return null;
    } else if (!data) {
      if (!providedFlow) return null;
    } else {
      agent = {
        id: options.agentId,
        name: (data.name as string | null) ?? null,
        workspaceId: (data.workspace_id as string | null) ?? null,
      };
      analysisVariables = (data as { variables?: unknown }).variables ?? null;
      const stored = isRecord(data.settings) ? (data.settings as Record<string, unknown>) : {};
      // An explicitly passed settings object wins, so a test call can preview
      // unsaved voice or model changes.
      settings = isRecord(options.settings) ? options.settings : stored;

      if (!providedFlow) {
        const loaded = loadFlowFromAgent(data.flow_data, stored, variables, (data as { variables?: unknown }).variables);
        builderNodes = loaded.builderNodes;
        warnings.push(...loaded.warnings);
        variables = loaded.variables;
        variableNames = loaded.variableNames;
        if (!hasNodes(loaded.flow)) {
          for (const w of loaded.warnings) console.warn(`${logPrefix} ${w}`);
          return null;
        }
        flow = loaded.flow;
      } else {
        const flowData = isRecord(data.flow_data) ? data.flow_data : {};
        const fromFlow = Array.isArray(flowData.variables) ? flowData.variables : [];
        const fromSettings = Array.isArray(stored.variables) ? stored.variables : [];
        variableNames = [...fromFlow, ...fromSettings]
          .map((item) => (isRecord(item) ? String(item.name ?? "").trim() : ""))
          .filter(Boolean);
      }
    }
  }

  if (!flow) return null;
  flow = applyStartSpeaker(flow, options.startSpeaker);

  if (!options.agentId && providedFlow) {
    const declared = Array.isArray((options.flow as { variables?: unknown[] })?.variables)
      ? ((options.flow as { variables: unknown[] }).variables ?? [])
      : Array.isArray(settings.variables)
        ? (settings.variables as unknown[])
        : [];
    variables = { ...mergeRuntimeVariables(declared, variables), ...variables };
    variableNames = declared
      .map((item) =>
        typeof item === "object" && item && "name" in item
          ? String((item as { name?: unknown }).name ?? "").trim()
          : "",
      )
      .filter(Boolean);
  }

  const rawCf = isRecord(settings.rawConversationFlow) ? settings.rawConversationFlow : {};
  const tools: Array<Record<string, unknown>> = [
    ...(Array.isArray(flow.tools) ? (flow.tools as Array<Record<string, unknown>>) : []),
  ];
  if (tools.length === 0 && Array.isArray(rawCf.tools)) {
    tools.push(...(rawCf.tools as Array<Record<string, unknown>>));
  }
  if (tools.length > 0 && (!Array.isArray(flow.tools) || flow.tools.length === 0)) {
    flow = { ...flow, tools };
  }

  // Cal.com booking steps: give them their key and event type (node → agent → workspace).
  if (calcomPresetNodes(flow.nodes).length > 0) {
    let workspaceCal: CalcomDefaults | null = null;
    if (agent?.workspaceId && options.supabase) {
      const { data: ws } = await options.supabase
        .from("workspace_settings")
        .select("calcom_api_key, default_event_type_id, timezone")
        .eq("workspace_id", agent.workspaceId)
        .maybeSingle();
      if (ws) {
        workspaceCal = {
          apiKey: (ws.calcom_api_key as string | null) ?? null,
          eventTypeId: (ws.default_event_type_id as number | null) ?? null,
          timezone: (ws.timezone as string | null) ?? null,
        };
      }
    }
    const withCal = withCalcomTools({
      tools,
      flowNodes: flow.nodes,
      builderNodes,
      booking: settings.booking,
      workspace: workspaceCal,
      phoneCountryCode: typeof settings.phoneCountryCode === "string" ? settings.phoneCountryCode : null,
    });
    const ready = withCal.filter((t) => typeof t.cal_api_key === "string" && t.cal_api_key).length;
    if (ready < calcomPresetNodes(flow.nodes).length) {
      warnings.push("a Cal.com booking step has no Cal.com key or event type — connect Cal.com in Settings → Calendar");
    }
    tools.splice(0, tools.length, ...withCal);
    flow = { ...flow, tools };
  }

  // Agent locale settings → the variables date/time rendering reads. A flow (or call-time value)
  // that sets `timezone` / `locale` itself still wins.
  const agentTimezone = String(settings.timezone ?? "").trim();
  if (agentTimezone && !String(variables.timezone ?? "").trim()) {
    variables = { ...variables, timezone: agentTimezone };
  }
  const agentLocale = String(
    (Array.isArray(settings.speechLanguages) ? settings.speechLanguages[0] : undefined) ??
      settings.language ??
      "",
  ).trim();
  if (agentLocale && agentLocale !== "multi" && !String(variables.locale ?? "").trim()) {
    variables = { ...variables, locale: agentLocale };
  }

  const agentLanguages = (
    Array.isArray(settings.speechLanguages)
      ? (settings.speechLanguages as unknown[]).map((l) => String(l ?? "").trim())
      : [String(settings.language ?? "").trim()]
  ).filter(Boolean);

  const variableKeys = Object.keys(variables);
  console.info(
    `${logPrefix} graph variables: ${variableKeys.length ? variableKeys.join(", ") : "(none)"}` +
      (options.startSpeaker ? ` start_speaker=${options.startSpeaker}` : ""),
  );

  const configuredModel = resolveWebeeSpeechModel(settings);
  const classifierModel = resolveWebeeClassifierModel(settings);
  const strongClassifierModel = resolveWebeeStrongClassifierModel(settings);
  const llmProvider = resolveWebeeLlmProvider(settings);
  console.info(
    `${logPrefix} graph LLM provider=${llmProvider} speech=${configuredModel} classifier=${classifierModel}`,
  );
  const aligned = alignFlowModelsToEngine(flow, configuredModel, llmProvider);
  flow = aligned.flow;
  for (const warning of aligned.warnings) console.warn(`${logPrefix} ${warning}`);

  // Knowledge base: this engine has no retrieval service, so the documents' text joins the global
  // prompt (a stable, cached prefix). Previously only the ids reached the model.
  const kbConfig = isRecord(settings.kbConfig) ? settings.kbConfig : {};
  const kb = buildKnowledgeBaseSection(
    Array.isArray(settings.kbDocuments) ? (settings.kbDocuments as KbDocLike[]) : [],
    { instruction: typeof kbConfig.instruction === "string" ? kbConfig.instruction : undefined },
  );
  if (kb.text) {
    flow = { ...flow, global_prompt: [flow.global_prompt ?? "", kb.text].filter(Boolean).join("\n\n") };
  }
  if (kb.missing.length) {
    console.warn(`${logPrefix} knowledge-base documents with no local text (not used): ${kb.missing.join(", ")}`);
  }
  if (kb.truncated.length) {
    console.warn(`${logPrefix} knowledge base over the prompt cap; truncated: ${kb.truncated.join(", ")}`);
  }
  let vm!: ConversationVm;
  const llm = createTracedVmLlm(
    createOpenAiVmLlm({
      apiKey,
      provider: llmProvider,
      defaultModel: configuredModel,
      classifierModel,
      openAiClassifierModel: resolveWebeeOpenAiClassifierModel(settings),
      temperature: resolveSpeechTemperature(settings, flow.model_temperature),
      // One agent's calls share the same long system prefix; one key keeps them on one cache.
      promptCacheKey: options.agentId ? `webee-agent-${options.agentId}` : undefined,
      onUsage: options.onLlmUsage,
    }),
    () => vm.getTurnTrace(),
  );

  vm = new ConversationVm({
    flow,
    llm,
    routingMode: resolveRoutingMode(settings),
    variables,
    model: configuredModel,
    classifierModel,
    strongClassifierModel,
    languageLock: buildLanguageLockInstruction(
      Array.isArray(settings.speechLanguages)
        ? (settings.speechLanguages as string[])
        : settings.language
          ? [String(settings.language)]
          : undefined,
      String(settings.language ?? "en-US"),
    ),
    // English word-list routing heuristics only when every language the agent may speak is English.
    englishRules: agentLanguages.length === 0 || agentLanguages.every((l) => /^en(-|$)/i.test(l)),
    variableNames,
    hooks: createVmHooks({
      tools,
      defaultTimezone: agentTimezone || undefined,
      sendSms: options.sendSms,
      log: (message, meta) => console.warn(`${logPrefix} ${message}`, meta ?? ""),
    }),
  });

  warnings.push(...vm.getWarnings());
  return {
    vm,
    // webeeVoiceId is a Fish Audio model id; voice_id/voiceId are OmniVoice ids
    // like "11labs-Adrian", which Fish would reject. Prefer the native field and
    // let the TTS provider fall back to its own default when it is unset.
    voiceId: resolveCallVoiceId({ settings }),
    model: configuredModel,
    warnings,
    agent,
    settings,
    analysisVariables,
  };
}
