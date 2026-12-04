/**
 * Conversation graph VM — load a flow from a stored agent.
 *
 * Agents persist the builder graph (`flow_data`) plus `settings`, not the
 * Retell-shaped flow. Rather than teach the VM a second schema, we run the same
 * exporter that produces the JSON Retell receives, so a native call and a Retell
 * call interpret byte-identical graphs. That equivalence is what makes shadow
 * testing meaningful.
 *
 * Relative imports only — this module is reachable from vite.config.ts.
 */

import { exportAgentJson } from "../../builder/export-conversation-flow";
import { appendHandbookInstructions } from "./handbook-instructions.shared";
import { defaultVariableValues } from "../../builder/default-variables.shared";
import type { ConversationFlow, VariableValue } from "./types";

export interface LoadedFlow {
  flow: ConversationFlow;
  /** Seeded at call time from CRM/dialer or explicit runtimeDefault — not analysis examples. */
  variables: Record<string, VariableValue>;
  /** Declared collect / analysis variable names. */
  variableNames: string[];
  /** Non-fatal problems, surfaced rather than swallowed. */
  warnings: string[];
  /** The builder nodes the flow was compiled from (their `data` keeps per-node tool settings). */
  builderNodes: unknown[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Build a runnable conversation flow from an agent's stored builder graph.
 *
 * The exporter validates as it goes and throws on things Retell would reject
 * (a dynamic transfer with no variable, a malformed extension). Since a caller
 * may already be connected when this runs, an export failure falls back to the
 * round-tripped `rawConversationFlow` when the agent was imported, and otherwise
 * surfaces an empty flow for the caller to handle.
 */
export function loadFlowFromAgent(
  flowData: unknown,
  settings: unknown,
  dynamicVariables: Record<string, VariableValue> = {},
  /** The agent row's `variables` column — where the builder saves the agent's declared fields. */
  agentVariables?: unknown,
): LoadedFlow {
  const warnings: string[] = [];
  const cfg = isRecord(settings) ? settings : {};
  const published = isRecord(cfg.publishedSnapshot) ? cfg.publishedSnapshot : null;
  const publishedFlow = published && isRecord(published.flowData) ? published.flowData : null;
  const data = publishedFlow ?? (isRecord(flowData) ? flowData : {});
  if (publishedFlow) {
    warnings.push("using published snapshot for the live call");
  }

  const nodes = Array.isArray(data.nodes) ? data.nodes : [];
  const edges = Array.isArray(data.edges) ? data.edges : [];
  // The builder saves an agent's fields in the row's `variables` column, not in flow_data or
  // settings. Reading only those two left every builder-saved agent with no declared fields: the
  // engine captured nothing from the caller's replies, so its "collected this call — do not
  // re-ask" list stayed empty and the agent asked again for things it had already been told.
  const declared = Array.isArray(published?.variables)
    ? published.variables
    : Array.isArray(data.variables) && data.variables.length
      ? data.variables
      : Array.isArray(cfg.variables) && cfg.variables.length
        ? cfg.variables
        : Array.isArray(agentVariables)
          ? agentVariables
          : [];

  let flow: ConversationFlow = {};
  try {
    // The exporter's parameter types come from the builder's React-Flow store;
    // stored rows carry the same shape without the class instances.
    const agent = exportAgentJson(
      nodes as never,
      edges as never,
      cfg as never,
      declared as never,
    ) as Record<string, unknown>;
    if (isRecord(agent.conversationFlow)) flow = agent.conversationFlow as ConversationFlow;
  } catch (err) {
    warnings.push(
      `flow export failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    const raw = cfg.rawConversationFlow;
    if (isRecord(raw) && Array.isArray(raw.nodes) && raw.nodes.length > 0) {
      warnings.push("using the imported rawConversationFlow instead");
      flow = raw as ConversationFlow;
    }
  }

  if (!Array.isArray(flow.nodes) || flow.nodes.length === 0) {
    warnings.push("agent has no conversation-flow nodes to execute");
  }

  // Retell's own platform applies handbook_config internally for a Retell-deployed agent, so the
  // exported flow above is left exactly as Retell expects it. The native engine has no such
  // built-in behaviour — only whatever text the LLM actually sees — so the equivalent instructions
  // are appended here, for this compiled-for-native-execution copy only.
  // The agent's business details, then whatever the call itself passes (which wins).
  const variables = { ...seedVariables(declared), ...defaultVariableValues(cfg), ...dynamicVariables };
  // Filled once, at call start, so the prompt stays the same bytes all call (prompt cache).
  flow.global_prompt = fillKnownVariables(appendHandbookInstructions(flow.global_prompt ?? "", cfg), variables);

  return {
    flow,
    variables,
    variableNames: declared
      .map((item) => (isRecord(item) ? String(item.name ?? "").trim() : ""))
      .filter(Boolean),
    warnings,
    builderNodes: nodes,
  };
}

/**
 * Replace {{name}} with its value where the call has one; anything unset is left as written for
 * the engine's own handling, never blanked.
 */
export function fillKnownVariables(text: string, variables: Record<string, VariableValue>): string {
  return text.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (whole, name: string) => {
    const v = variables[name];
    return typeof v === "string" ? (v.trim() ? v : whole) : typeof v === "number" || typeof v === "boolean" ? String(v) : whole;
  });
}

/**
 * Seed variables from a stored agent without compiling its flow.
 *
 * Builder `defaultValue` / Retell `examples` are post-call analysis hints, not a
 * live lead. Only an explicit `runtimeDefault` (or call-time dynamic values)
 * belongs in the VM store.
 */
export function seedVariablesFromAgent(
  flowData: unknown,
  settings: unknown,
): Record<string, VariableValue> {
  const data = isRecord(flowData) ? flowData : {};
  const cfg = isRecord(settings) ? settings : {};
  const declared = Array.isArray(data.variables)
    ? data.variables
    : Array.isArray(cfg.variables)
      ? cfg.variables
      : [];
  return seedVariables(declared);
}

/** Builder variable rows → runtime map. Analysis examples are not runtime values. */
export function variablesArrayToMap(
  declared: Array<{ name?: string; runtimeDefault?: string; defaultValue?: string; examples?: string[] }>,
): Record<string, VariableValue> {
  return seedVariables(declared);
}

/**
 * Merge call-time values over any explicit runtime defaults.
 * Analysis `defaultValue` / `examples` are not applied.
 */
export function mergeRuntimeVariables(
  declared: unknown[],
  dynamic: Record<string, VariableValue> = {},
): Record<string, VariableValue> {
  return { ...seedVariables(declared), ...dynamic };
}

/**
 * Pre-populate variables that carry an explicit call-time default.
 *
 * Builder `defaultValue` is a post-call analysis example (Retell import copies
 * `examples[0]` into it). Speaking that as a live lead skips collect nodes and
 * dumps sample PII. Only `runtimeDefault` is seeded; everything else stays
 * absent until the CRM/dialer or the caller provides it.
 */
function seedVariables(declared: unknown[]): Record<string, VariableValue> {
  const out: Record<string, VariableValue> = {};
  for (const item of declared) {
    if (!isRecord(item)) continue;
    const name = String(item.name ?? "").trim();
    if (!name) continue;
    const value = item.runtimeDefault ?? item.runtime_default;
    if (value === undefined || value === null || value === "") continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      out[name] = value;
    }
  }
  return out;
}
