/**
 * Client Forms — shapes and rules shared by the server, the admin page and the public form page.
 *
 * A form template is an uploaded fillable PDF. Its fields are read from the PDF itself (whatever
 * the author named them), so nothing here knows about any particular form: labels come from the
 * PDF's own tooltip or the field name, and can be renamed per template.
 */

export type FormFieldType = "text" | "checkbox" | "select" | "radio";

export interface FormField {
  /** The PDF field's own name — the key answers are stored and written back under. */
  name: string;
  label: string;
  type: FormFieldType;
  /** 0-based page the field sits on. */
  page: number;
  multiline?: boolean;
  maxLength?: number;
  options?: string[];
  defaultValue?: string | boolean;
  required?: boolean;
  /** Hidden fields are not shown to the client (e.g. "for office use" boxes). */
  hidden?: boolean;
}

export type FormValues = Record<string, string | boolean>;

export const FORM_CATEGORIES = [
  { id: "onboarding", label: "Onboarding" },
  { id: "agreement", label: "Agreement" },
  { id: "script", label: "Script" },
  { id: "invoice", label: "Invoice" },
  { id: "security", label: "Security & compliance" },
  { id: "other", label: "Other" },
] as const;

export type FormLinkStatus = "sent" | "opened" | "submitted" | "revoked";

/** Longest single answer kept; a PDF text box never needs more. */
export const MAX_ANSWER_CHARS = 10_000;
/** Resubmissions allowed on one link before it must be re-issued. */
export const MAX_SUBMISSIONS_PER_LINK = 25;

/** "from_company" → "From company". */
export function humaniseFieldName(name: string): string {
  const words = name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_\-.\[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!words) return name;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Labels for a set of field names. A trailing index the author's tool appended ("faq_question_3")
 * is dropped when that leaves a unique, multi-word label; otherwise the name is kept whole so two
 * fields never share a label.
 */
export function labelsForFieldNames(names: string[]): Map<string, string> {
  const stripped = new Map<string, string>();
  for (const n of names) {
    const s = n.replace(/[_\-\s]+\d+$/, "");
    stripped.set(n, s && s !== n && /[_\-\s]/.test(s) ? s : n);
  }
  const counts = new Map<string, number>();
  for (const s of stripped.values()) counts.set(s, (counts.get(s) ?? 0) + 1);
  const out = new Map<string, string>();
  for (const n of names) {
    const s = stripped.get(n)!;
    out.set(n, humaniseFieldName((counts.get(s) ?? 0) > 1 ? n : s));
  }
  return out;
}

/** Only known, visible fields, coerced to their type and trimmed. */
export function cleanFormValues(fields: FormField[], raw: Record<string, unknown>): FormValues {
  const out: FormValues = {};
  for (const f of fields) {
    if (f.hidden) continue;
    const v = raw[f.name];
    if (v === undefined || v === null) continue;
    if (f.type === "checkbox") {
      out[f.name] = v === true || v === "true" || v === "on" || v === "yes";
      continue;
    }
    const s = String(v).replace(/\r\n/g, "\n").slice(0, f.maxLength || MAX_ANSWER_CHARS);
    const t = f.multiline ? s.replace(/\s+$/, "") : s.trim();
    if (!t) continue;
    if ((f.type === "select" || f.type === "radio") && f.options?.length && !f.options.includes(t)) continue;
    out[f.name] = t;
  }
  return out;
}

/** Labels of required fields left empty. */
export function missingRequiredFields(fields: FormField[], values: FormValues): string[] {
  return fields
    .filter((f) => f.required && !f.hidden)
    .filter((f) => (f.type === "checkbox" ? values[f.name] !== true : !String(values[f.name] ?? "").trim()))
    .map((f) => f.label);
}

/** Apply per-field edits (label, required, hidden) by name; unknown names are ignored. */
export function applyFieldEdits(
  fields: FormField[],
  edits: Array<{ name: string; label?: string; required?: boolean; hidden?: boolean }>,
): FormField[] {
  const byName = new Map(edits.map((e) => [e.name, e]));
  return fields.map((f) => {
    const e = byName.get(f.name);
    if (!e) return f;
    const label = e.label?.trim();
    return {
      ...f,
      ...(label ? { label: label.slice(0, 200) } : {}),
      ...(e.required !== undefined ? { required: e.required } : {}),
      ...(e.hidden !== undefined ? { hidden: e.hidden } : {}),
    };
  });
}

/** A link the client can still use. */
export function linkIsOpen(link: { status: string; expires_at: string | null }, now = Date.now()): boolean {
  if (link.status === "revoked") return false;
  if (link.expires_at && new Date(link.expires_at).getTime() < now) return false;
  return true;
}
