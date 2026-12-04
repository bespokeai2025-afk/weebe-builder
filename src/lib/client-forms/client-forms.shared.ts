/**
 * Client Forms — shapes and rules shared by the server, the admin page and the public form page.
 *
 * A form template is either an uploaded fillable PDF — its fields read from the PDF itself, so
 * nothing here knows about any particular form — or a web form, whose fields are defined here
 * (from a preset) and which has no PDF behind it.
 */

/** "pdf": fields read from an uploaded PDF. "web": an online form defined in the app. */
export type FormTemplateSource = "pdf" | "web";

/** The PDF field types, plus the inputs only a web form has. */
export type FormFieldType = "text" | "checkbox" | "select" | "radio" | "email" | "tel" | "date" | "multiselect";

/** Lead columns a web form answer can fill when a submission is added to the pipeline. */
export type LeadField = "full_name" | "email" | "phone" | "company_name";

export interface FormField {
  /** The PDF field's own name (or the web field's key) — the key answers are stored under. */
  name: string;
  label: string;
  type: FormFieldType;
  /** 0-based page the field sits on (web forms: its section's index). */
  page: number;
  /** Web forms: the heading of the group this field sits in. */
  section?: string;
  /** Web forms: a line of guidance under the label. */
  help?: string;
  placeholder?: string;
  /** Web forms: the lead column this answer fills when the submission goes to the pipeline. */
  leadField?: LeadField;
  multiline?: boolean;
  maxLength?: number;
  options?: string[];
  defaultValue?: string | boolean;
  required?: boolean;
  /** Hidden fields are not shown to the client (e.g. "for office use" boxes). */
  hidden?: boolean;
}

export type FormValues = Record<string, string | boolean>;

export interface FormTemplateSettings {
  /** Each submission creates (or updates) a lead in the sales pipeline. */
  addToPipeline?: boolean;
  /** The pipeline column new leads start in. */
  pipelineStage?: string;
}

/** A multi-select answer is stored as one string, one choice per line. */
export const MULTI_SEPARATOR = "\n";

export function splitMulti(value: string | boolean | undefined): string[] {
  return typeof value === "string" ? value.split(MULTI_SEPARATOR).map((v) => v.trim()).filter(Boolean) : [];
}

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
    if (f.type === "multiselect") {
      const chosen = (Array.isArray(v) ? v.map(String) : splitMulti(String(v)))
        .map((o) => o.trim())
        .filter((o) => !f.options?.length || f.options.includes(o));
      const unique = [...new Set(chosen)];
      if (unique.length) out[f.name] = unique.join(MULTI_SEPARATOR);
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

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Labels of answers in the wrong shape: an email, phone number or date that cannot be one. */
export function invalidFields(fields: FormField[], values: FormValues): string[] {
  const bad: string[] = [];
  for (const f of fields) {
    const v = values[f.name];
    if (typeof v !== "string" || !v) continue;
    if (f.type === "email" && !EMAIL.test(v)) bad.push(f.label);
    else if (f.type === "tel") {
      const digits = v.replace(/\D/g, "");
      if (digits.length < 7 || digits.length > 15 || /[^\d\s()+\-.]/.test(v)) bad.push(f.label);
    } else if (f.type === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(v)) bad.push(f.label);
  }
  return bad;
}

/** A readable copy of the answers ("Label: answer"), in form order — for notes and emails. */
export function answersAsText(fields: FormField[], values: FormValues): string {
  const lines: string[] = [];
  let section = "";
  for (const f of fields) {
    const v = values[f.name];
    if (v === undefined || v === "" || v === false) continue;
    if (f.section && f.section !== section) {
      section = f.section;
      lines.push("", `${section}`);
    }
    const answer = v === true ? "Yes" : f.type === "multiselect" ? splitMulti(v).join(", ") : String(v);
    lines.push(`${f.label}: ${answer}`);
  }
  return lines.join("\n").trim();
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
