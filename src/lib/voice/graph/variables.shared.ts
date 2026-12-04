/**
 * One variable engine for every node mode.
 *
 * Static → resolve → TTS
 * Prompt → resolve → LLM → TTS
 * Hybrid prefix → resolve → TTS, then prompt → resolve → LLM → TTS
 *
 * Unresolved `{{name}}` is left in place for operators unless `stripUnresolved`
 * is set (speech / LLM paths must never speak the braces).
 *
 * Relative imports only — reachable from the voice gateway bundle.
 */

import type { VariableValue } from "./types";
import { defaultTimezone } from "../engine-config.shared";

const PLACEHOLDER = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_.]*)\s*\}\}/g;

export function referencedVariableNames(text: string): string[] {
  const names = new Set<string>();
  const re = new RegExp(PLACEHOLDER.source, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) names.add(match[1]!);
  return [...names];
}

/**
 * Render a non-scalar variable value.
 *
 * `{{available_slots}}` holding an array of objects used to stringify to
 * "[object Object],[object Object]" — and on a static node that went straight
 * to TTS and was read aloud. Arrays and objects are legitimate variable values
 * (tool output, workflow results), so they need a defined rendering:
 *
 *   speech  — human-readable, for anything heading to TTS
 *   prompt  — compact JSON, so the LLM keeps the full structure it can reason
 *             over (an appointment list is far more useful to it as data)
 *
 * Both paths share one resolver; only the rendering differs.
 */
export type VariableFormat = "speech" | "prompt";

function renderScalar(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function renderForSpeech(value: unknown): string | undefined {
  const scalar = renderScalar(value);
  if (scalar !== undefined) return scalar;

  if (Array.isArray(value)) {
    const parts = value
      .map((item) => {
        const s = renderScalar(item);
        if (s !== undefined) return s;
        if (item && typeof item === "object") {
          // Speak the object's own scalar values, not its shape.
          const inner = Object.values(item as Record<string, unknown>)
            .map(renderScalar)
            .filter((v): v is string => v !== undefined);
          return inner.length ? inner.join(" ") : undefined;
        }
        return undefined;
      })
      .filter((v): v is string => v !== undefined && v !== "");
    if (parts.length === 0) return undefined;
    if (parts.length === 1) return parts[0];
    return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  }

  if (value && typeof value === "object") {
    const parts = Object.values(value as Record<string, unknown>)
      .map(renderScalar)
      .filter((v): v is string => v !== undefined && v !== "");
    return parts.length ? parts.join(" ") : undefined;
  }
  return undefined;
}

function renderForPrompt(value: unknown): string | undefined {
  const scalar = renderScalar(value);
  if (scalar !== undefined) return scalar;
  if (value && typeof value === "object") {
    try {
      const json = JSON.stringify(value);
      return json && json !== "{}" && json !== "[]" ? json : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function renderVariableValue(value: unknown, format: VariableFormat): string | undefined {
  return format === "prompt" ? renderForPrompt(value) : renderForSpeech(value);
}

export function lookupRuntimeValue(
  runtime: Record<string, VariableValue>,
  name: string,
  format: VariableFormat = "speech",
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(runtime, name)) {
    const rendered = renderVariableValue(runtime[name], format);
    if (rendered !== undefined) return rendered;
  }
  if (name === "caller_number") {
    const alias = runtime.user_number ?? runtime.from_number ?? runtime.customer_phone;
    const rendered = renderVariableValue(alias, format);
    if (rendered !== undefined) return rendered;
  }
  if (name.includes(".")) {
    const nested = lookupNested(runtime, name, format);
    if (nested !== undefined) return nested;
  }
  // Case-insensitive fallback. Providers are inconsistent about casing — Retell
  // sends `First_name` where a flow was written against `{{first_name}}` — and
  // a case mismatch silently produced an empty name rather than any error.
  // Exact match above always wins; this only rescues a miss.
  const wanted = name.toLowerCase();
  for (const key of Object.keys(runtime)) {
    if (key.toLowerCase() !== wanted) continue;
    const rendered = renderVariableValue(runtime[key], format);
    if (rendered !== undefined) return rendered;
  }
  return systemVariable(name, runtime);
}

/** Flatten a tool JSON object into `{{tool.field}}` (and bare `{{field}}`) keys. */
export function flattenToolVariables(
  toolName: string,
  payload: unknown,
): Record<string, VariableValue> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return {};
  const ns = String(toolName || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const out: Record<string, VariableValue> = {};
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) continue;
    if (value === undefined || value === null || value === "") continue;
    if (typeof value === "object") continue;
    const scalar = String(value);
    if (!(key in out)) out[key] = scalar;
    if (ns) out[`${ns}.${key}`] = scalar;
  }
  return out;
}

export function parseToolOutputVariables(
  toolName: string,
  output: string,
): Record<string, VariableValue> {
  const trimmed = output.trim();
  if (!trimmed) return {};
  try {
    return flattenToolVariables(toolName, JSON.parse(trimmed));
  } catch {
    return {};
  }
}

/**
 * A tool's declared outputs — Retell's `response_variables`, `{ variable: "path.in.result" }` — read
 * out of its JSON result. Native used to ignore them: flows reading `{{booking_message}}` or
 * `{{slot_message}}` (declared as `message`) always saw them empty, so a "booking_message contains
 * Booked" exit could never fire after a successful booking. Paths are dot-separated, with numeric
 * segments for array items; objects and arrays are kept as JSON text.
 */
export function mapToolResponseVariables(
  output: string,
  mapping: Record<string, unknown> | null | undefined,
): Record<string, VariableValue> {
  const entries = Object.entries(mapping ?? {}).filter(
    ([name, path]) => name.trim() && typeof path === "string" && path.trim(),
  ) as Array<[string, string]>;
  if (entries.length === 0) return {};
  let root: unknown;
  try {
    root = JSON.parse(output.trim());
  } catch {
    return {};
  }
  const out: Record<string, VariableValue> = {};
  for (const [name, path] of entries) {
    let cur: unknown = root;
    for (const seg of path.trim().split(".")) {
      if (cur === null || cur === undefined) break;
      cur = Array.isArray(cur) && /^\d+$/.test(seg) ? cur[Number(seg)] : (cur as Record<string, unknown>)[seg];
    }
    if (cur === undefined || cur === null) continue;
    out[name.trim()] =
      typeof cur === "string" || typeof cur === "number" || typeof cur === "boolean" ? cur : JSON.stringify(cur);
  }
  return out;
}

/** Fill `{{placeholders}}` from call context. Shared by static TTS and LLM prompts. */
export function resolveVariables(
  text: string,
  runtime: Record<string, VariableValue>,
  opts: {
    stripUnresolved?: boolean;
    titleCaseNames?: boolean;
    /** How non-scalar values render. Speech joins readably; prompt keeps JSON. */
    format?: VariableFormat;
  } = {},
): string {
  if (!text || !text.includes("{{")) return text;
  // Two passes. The strict one handles real references. The loose one exists
  // because an LLM writing its own line will sometimes emit a near-miss —
  // "{{first name}}" instead of "{{first_name}}" — which the strict pattern
  // does not match, so it was neither resolved nor stripped and Fish read the
  // braces out loud on a live call. Normalising the spelling rescues the value;
  // stripping whatever is left guarantees braces never reach TTS.
  const re = new RegExp(PLACEHOLDER.source, "g");
  const strict = text.replace(re, (match, name: string) => {
    const raw = lookupRuntimeValue(runtime, name, opts.format ?? "speech");
    if (raw === undefined) return opts.stripUnresolved ? "" : match;
    if (
      opts.titleCaseNames &&
      (/(^|_)name$/i.test(name) || /^(first_name|last_name|First_name)$/.test(name))
    ) {
      return raw.replace(/\b\w/g, (c) => c.toUpperCase());
    }
    return raw;
  });

  if (!strict.includes("{{")) return strict;
  return strict.replace(/\{\{([^{}]{0,120})\}\}/g, (match, inner: string) => {
    const normalized = String(inner)
      .trim()
      .replace(/[\s-]+/g, "_")
      .replace(/[^a-zA-Z0-9_.]/g, "");
    if (normalized) {
      const raw = lookupRuntimeValue(runtime, normalized, opts.format ?? "speech");
      if (raw !== undefined) {
        if (
          opts.titleCaseNames &&
          (/(^|_)name$/i.test(normalized) || /^(first_name|last_name)$/i.test(normalized))
        ) {
          return raw.replace(/\b\w/g, (c) => c.toUpperCase());
        }
        return raw;
      }
    }
    // Unresolvable: drop it rather than speak punctuation aloud.
    return opts.stripUnresolved ? "" : match;
  });
}

/**
 * LLMs copy prompt scaffolds like `[chosen date and time]`. Fill those from
 * runtime vars, or drop them so they are never spoken.
 */
export function fillBracketPlaceholders(
  text: string,
  runtime: Record<string, VariableValue>,
): string {
  if (!text || !text.includes("[")) return text;
  return text
    .replace(/\[([^\]]+)\]/g, (match, inner: string) => {
      const label = inner.trim();
      if (!label) return "";
      const filled = bracketAliasValue(label, runtime);
      if (filled) return filled;
      if (/^(chosen|selected|the |your |insert |email|date|time|name|phone|address)/i.test(label)) {
        return "";
      }
      return match;
    })
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([,!.?])/g, "$1");
}

function firstValue(runtime: Record<string, VariableValue>, names: string[]): string | undefined {
  for (const name of names) {
    const value = lookupRuntimeValue(runtime, name);
    if (value) return value;
  }
  return undefined;
}

function bracketAliasValue(
  label: string,
  runtime: Record<string, VariableValue>,
): string | undefined {
  const compact = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  const direct = lookupRuntimeValue(runtime, compact) ?? lookupRuntimeValue(runtime, label);
  if (direct) return direct;
  if (/date/.test(compact) && /time/.test(compact)) {
    const date = firstValue(runtime, [
      "appointment_date",
      "available_date",
      "selected_date",
      "requested_day",
    ]);
    const time = firstValue(runtime, [
      "appointment_time",
      "available_time",
      "selected_time",
      "requested_time",
    ]);
    if (date && time) return `${date} at ${time}`;
    return date ?? time ?? firstValue(runtime, ["matched_slot", "calendar.matched_slot", "start"]);
  }
  if (/email/.test(compact)) {
    return firstValue(runtime, ["email", "customer_email", "email_address"]);
  }
  if (/(^|_)name$/.test(compact) || compact === "full_name" || compact === "caller_name") {
    const full = firstValue(runtime, ["customer_name", "full_name", "name"]);
    if (full) return full;
    const first = firstValue(runtime, ["first_name"]);
    const last = firstValue(runtime, ["last_name"]);
    if (first && last) return `${first} ${last}`;
    return first ?? last;
  }
  if (/phone|mobile/.test(compact)) {
    return firstValue(runtime, [
      "mobile",
      "phone",
      "customer_phone",
      "user_number",
      "caller_number",
    ]);
  }
  if (/date/.test(compact)) {
    return firstValue(runtime, ["appointment_date", "available_date", "current_date"]);
  }
  if (/time/.test(compact)) {
    return firstValue(runtime, ["appointment_time", "available_time", "matched_slot"]);
  }
  return undefined;
}

function lookupNested(
  runtime: Record<string, VariableValue>,
  path: string,
  format: VariableFormat = "speech",
): string | undefined {
  const parts = path.split(".");
  let current: unknown = runtime;
  for (const part of parts) {
    if (current === null || current === undefined) return undefined;
    if (typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return renderVariableValue(current, format);
}

/**
 * Locale for spoken dates/times: the flow's `locale` variable (seeded from the agent's language by
 * the native runtime), else en-GB — the format this used before agents carried a locale.
 */
function resolveLocale(runtime: Record<string, VariableValue>): string {
  const raw = String(runtime.locale ?? "").trim();
  if (raw && raw !== "multi") {
    try {
      new Intl.DateTimeFormat(raw);
      return raw;
    } catch {
      /* not a BCP-47 tag — fall through */
    }
  }
  return "en-GB";
}

/**
 * Real bug: neither call below named a `timeZone`, so both silently used the server process's own
 * local clock — whatever timezone the box the gateway happens to be deployed in runs on. A caller
 * hearing "the time is 3 PM" when it was actually 8 PM their time (or `current_date` landing on the
 * wrong calendar day entirely near midnight) is indistinguishable from the variable just being
 * wrong, which is exactly what got reported. Every flow seen in this codebase is UK business
 * hours/UK postcodes/UK phone formats — there is no per-agent timezone setting to read instead
 * (`lookupRuntimeValue` has no settings in scope at all, only the variable map), so this is the
 * same "assume UK" default already made elsewhere (`wbahDateTimeOptions`), not a new one.
 */
const FALLBACK_TIMEZONE = defaultTimezone();

/**
 * The flow's own `timezone` variable (any IANA name) wins, then the deployment's
 * `WEBEE_DEFAULT_TIMEZONE`; the UK fallback only applies when neither is set, so an agent for any
 * other region fixes this by declaring a variable rather than by a code change.
 */
function resolveTimezone(runtime: Record<string, VariableValue>): string {
  for (const candidate of [runtime.timezone, process.env.WEBEE_DEFAULT_TIMEZONE]) {
    const tz = String(candidate ?? "").trim();
    if (!tz) continue;
    try {
      new Intl.DateTimeFormat("en-GB", { timeZone: tz });
      return tz;
    } catch {
      /* not an IANA name — try the next source */
    }
  }
  return FALLBACK_TIMEZONE;
}

function systemVariable(name: string, runtime: Record<string, VariableValue>): string | undefined {
  const SYSTEM_VARIABLE_TIMEZONE = resolveTimezone(runtime);
  const locale = resolveLocale(runtime);
  const now = new Date();
  if (name === "current_date") {
    return now.toLocaleDateString(locale, {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: SYSTEM_VARIABLE_TIMEZONE,
    });
  }
  if (name === "current_time") {
    return now.toLocaleTimeString(locale, {
      hour: "numeric",
      minute: "2-digit",
      timeZone: SYSTEM_VARIABLE_TIMEZONE,
    });
  }
  return undefined;
}

/**
 * Variables this text references that have no usable value yet.
 *
 * Needed for Retell parity: in Retell a prompt reading "Confirm your email is {{email}}" speaks the
 * email when it is known and asks for it when it is not. Here the speech path stripped the
 * unresolved reference, so the model received the fragment "Confirm your email is , is that
 * right?" with no sign that anything was missing — and either read the fragment or invented a
 * value. Knowing which references are empty is what lets the prompt say so.
 */
export function missingVariableNames(
  text: string,
  runtime: Record<string, VariableValue>,
): string[] {
  if (!text || !text.includes("{{")) return [];
  return referencedVariableNames(text).filter((name) => {
    const value = lookupRuntimeValue(runtime, name, "prompt");
    return value === undefined || !String(value).trim();
  });
}

/**
 * A prompt step's text with every sentence that reads a not-yet-known value taken out.
 *
 * Why: "I have your last name as {{last_name}} is that correct?" with no last name became the
 * script line "I have your last name as  is that correct?". The missing-variable rule told the
 * model to ask instead, but the script — restated as the last thing it reads — won, and a live
 * call said the line with the gap. A sentence built around a value cannot be said without it, so it
 * leaves the script; `missingReadbackTask` says what to do instead. Sentences are cut at . ? ! or a
 * line break; text with nothing missing comes back unchanged.
 */
export function withoutMissingReadbacks(
  text: string,
  missing: string[],
  variables: Record<string, VariableValue> = {},
): { text: string; dropped: string[]; lines: string[] } {
  const wanted = new Set(missing.filter(Boolean));
  if (wanted.size === 0 || !text || !text.includes("{{")) return { text, dropped: [], lines: [] };
  const dropped = new Set<string>();
  const lines: string[] = [];
  const out = text.replace(/[^.?!\n]+[.?!]*/g, (sentence) => {
    const hit = referencedVariableNames(sentence).filter((n) => wanted.has(n));
    if (hit.length === 0) return sentence;
    for (const n of hit) dropped.add(n);
    // The line's shape, with each missing value marked by what it is, so the model knows what it
    // is collecting ("…address as «property address line2» «city» post code «postcode property»")
    // instead of a list of field names.
    lines.push(
      resolveVariables(
        sentence.replace(new RegExp(PLACEHOLDER.source, "g"), (m, name: string) =>
          wanted.has(name) ? `«${humaniseVariableName(name)}»` : m,
        ),
        variables,
        { stripUnresolved: true },
      )
        .replace(/\s+/g, " ")
        .trim(),
    );
    return "";
  });
  return {
    text: out.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim(),
    dropped: [...dropped],
    lines,
  };
}

/** What a step does in place of the sentences `withoutMissingReadbacks` took out. */
export function missingReadbackTask(dropped: string[], lines: string[] = []): string | null {
  const names = [...new Set(dropped.filter(Boolean))].map(humaniseVariableName);
  if (names.length === 0) return null;
  const listed = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  const it = names.length === 1 ? "it" : "them";
  const shape = lines.length
    ? ` The line it reads back, once known (the «» parts are what is missing — never say this line now): ${lines.map((l) => `"${l}"`).join(" ")}`
    : "";
  return (
    `This step confirms the caller's ${listed}, but ${names.length === 1 ? "it is" : "they are"} not known yet.${shape} ` +
    `If the caller's most recent reply gives ${it}, say ${it} back in their words and ask if that is right. ` +
    `Otherwise ask the caller for what is missing in one short, natural question, in the words a person would use ` +
    `for the whole thing the line reads back, not a list of field names. Never say a sentence with a gap where ${it} would go.`
  );
}

/**
 * A plain question for values a step reads back but nobody has given yet — what the agent says
 * when the speech model has nothing. Reading the step's other lines instead put the builder's notes
 * down the phone ("if mobile is not detected please ask for it read numbers back in format…").
 */
export function missingValuesQuestion(dropped: string[]): string | null {
  const names = [...new Set(dropped.filter(Boolean))].map(humaniseVariableName).filter(Boolean);
  if (names.length === 0) return null;
  const listed = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `Could I take your ${listed}, please?`;
}

/** "mobile_number" → "mobile number", for asking a caller in plain words. */
export function humaniseVariableName(name: string): string {
  return name
    .replace(/\./g, " ")
    .replace(/_/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * The system rule that makes an unknown variable behave the way it does in Retell: ask for it,
 * never guess it, never say the placeholder.
 *
 * Returns null when nothing is missing, so a fully-populated call gets no extra instruction.
 */
export function missingVariablesRule(missing: string[]): string | null {
  const names = [...new Set(missing.filter(Boolean))];
  if (names.length === 0) return null;
  const listed = names.map((n) => `${humaniseVariableName(n)} ({{${n}}})`).join(", ");
  return [
    `Not provided yet: ${listed}.`,
    // A readback step ("Ok {{business_start_date}}, correct?") runs straight after the reply that
    // gave the value, before that reply's extraction lands — so the value is in the conversation
    // but not filled in here. Told only to ask, the model said "Ok, correct?" with nothing in it.
    "If the caller's most recent reply already gives one of these, use what they said, in their " +
      "words — that is what this step reads back.",
    "Otherwise, wherever the task relies on one of these, ASK the caller for it in one short, natural question " +
      "instead of stating it. Do not guess it, do not invent it, and do not put one kind of " +
      "information in place of another (an email is never a phone number).",
    "Never say a placeholder, a variable name, or curly braces out loud. If a sentence in the " +
      "task has a gap where one of these belongs, that gap means ask — do not read the sentence as written.",
  ].join(" ");
}
