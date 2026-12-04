/**
 * Agent-level variable values — the agent's own details, such as {{business_name}} — set once in
 * the builder and used on every call.
 *
 * A value passed with the call (CRM record, dialer, test-call form) wins over the default, so a
 * campaign can still personalise per lead. Exported to Retell as the conversation flow's
 * `default_dynamic_variables`.
 *
 * Relative imports only (reachable from vite.config.ts through the voice graph loader).
 */

export interface AgentDefaultVariable {
  name: string;
  value: string;
}

/** "Business name" / "{{business name}}" / "business-name" → "business_name". */
export function normalizeVariableName(raw: string): string {
  return String(raw ?? "")
    .replace(/[{}]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/** Clean list: normalised names, blanks dropped, the last value for a repeated name kept. */
export function cleanDefaultVariables(list: unknown): AgentDefaultVariable[] {
  if (!Array.isArray(list)) return [];
  const byName = new Map<string, string>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const name = normalizeVariableName(String((item as { name?: unknown }).name ?? ""));
    if (!name) continue;
    byName.set(name, String((item as { value?: unknown }).value ?? "").trim());
  }
  return [...byName].map(([name, value]) => ({ name, value }));
}

/** The defaults that have a value, as a name → value map for a call. */
export function defaultVariableValues(settings: unknown): Record<string, string> {
  const list = (settings as { defaultVariables?: unknown } | null)?.defaultVariables;
  const out: Record<string, string> = {};
  for (const { name, value } of cleanDefaultVariables(list)) if (value) out[name] = value;
  return out;
}

/** Names of every default, set or not — they count as known variables in the builder. */
export function defaultVariableNames(list: unknown): string[] {
  return cleanDefaultVariables(list).map((v) => v.name);
}

/** Retell's `default_dynamic_variables` → the builder's list. */
export function defaultVariablesFromRetell(raw: unknown): AgentDefaultVariable[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return cleanDefaultVariables(Object.entries(raw).map(([name, value]) => ({ name, value: String(value ?? "") })));
}
