/**
 * The details a salesperson records when adding a potential client by hand.
 *
 * The dropdown lists belong to the workspace (`SalesIntakeLists`, edited from the form), and the
 * form also lets people type a new industry, source, agent, integration kind, tool or need —
 * anything used on a lead is offered again next time (see `mergeOptions`). The details live on the lead under
 * `meta.sales_intake`; the parts with a natural column also go there (industry → business_type,
 * source → source_detail, area → business_address, next step → next_step).
 */

/**
 * A workspace's own dropdown lists, kept in `workspace_settings.sales_intake_options`. Nothing
 * industry-specific ships in code: a workspace starts empty and builds its lists here, and anything
 * typed on a lead is offered again (see `buildSalesIntakeOptions`).
 */
export interface SalesIntakeLists {
  industries: string[];
  leadSources: string[];
  teamSizes: string[];
  needs: string[];
  integrationKinds: IntegrationNeed[];
}

export const EMPTY_SALES_INTAKE_LISTS: SalesIntakeLists = {
  industries: [],
  leadSources: [],
  teamSizes: [],
  needs: [],
  integrationKinds: [],
};

/** Read stored lists, tolerating anything missing or malformed. */
export function readSalesIntakeLists(raw: unknown): SalesIntakeLists {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const strs = (v: unknown) => (Array.isArray(v) ? cleanList(v.filter((x): x is string => typeof x === "string")) : []);
  const kinds = Array.isArray(r.integrationKinds)
    ? cleanIntegrations(
        r.integrationKinds
          .filter((k): k is Record<string, unknown> => !!k && typeof k === "object")
          .map((k) => ({ kind: typeof k.kind === "string" ? k.kind : "", tools: strs(k.tools) })),
      )
    : [];
  return {
    industries: strs(r.industries),
    leadSources: strs(r.leadSources),
    teamSizes: strs(r.teamSizes),
    needs: strs(r.needs),
    integrationKinds: kinds,
  };
}

/** Stages a hand-added lead can start in — the early, working stages, not closed ones. */
export const STARTING_STAGES = ["lead", "qualified", "contact_made", "second_call", "bookings", "follow_up"] as const;
export type StartingStage = (typeof STARTING_STAGES)[number];

export interface SalesAgentRef {
  name: string;
  /** Set when the agent is a member of the workspace; the lead is then assigned to them. */
  userId: string | null;
}

export interface IntegrationNeed {
  kind: string;
  tools: string[];
}

export interface SalesIntake {
  industry: string;
  leadSource: string;
  salesAgent: SalesAgentRef;
  area: string | null;
  teamSize: string | null;
  integrations: IntegrationNeed[];
  needs: string[];
  nextStep: string | null;
  /** YYYY-MM-DD */
  followUpDate: string | null;
}

/** What the Add Lead form holds while it is being filled in. */
export interface SalesLeadDraft {
  full_name: string;
  phone: string;
  email: string;
  company_name: string;
  industry: string;
  leadSource: string;
  salesAgent: SalesAgentRef | null;
  area: string;
  teamSize: string;
  integrations: IntegrationNeed[];
  needs: string[];
  nextStep: string;
  followUpDate: string;
  stage: StartingStage;
  notes: string;
}

export function emptySalesLeadDraft(agent: SalesAgentRef | null = null): SalesLeadDraft {
  return {
    full_name: "",
    phone: "",
    email: "",
    company_name: "",
    industry: "",
    leadSource: "",
    salesAgent: agent,
    area: "",
    teamSize: "",
    integrations: [],
    needs: [],
    nextStep: "",
    followUpDate: "",
    stage: "lead",
    notes: "",
  };
}

const t = (v: string | null | undefined) => (v ?? "").trim();
const orNull = (v: string | null | undefined) => t(v) || null;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Labels of the required fields still empty, in form order. */
export function missingSalesLeadFields(d: SalesLeadDraft): string[] {
  const missing: string[] = [];
  if (!t(d.full_name)) missing.push("Contact name");
  if (t(d.phone).replace(/\D/g, "").length < 7) missing.push("Mobile number");
  if (!t(d.company_name)) missing.push("Business name");
  if (!t(d.industry)) missing.push("Industry");
  if (!t(d.leadSource)) missing.push("Lead source");
  if (!t(d.salesAgent?.name)) missing.push("Sales agent");
  return missing;
}

/** Labels of filled-in fields whose value isn't valid. */
export function invalidSalesLeadFields(d: SalesLeadDraft): string[] {
  const bad: string[] = [];
  if (t(d.email) && !EMAIL_RE.test(t(d.email))) bad.push("Email");
  if (t(d.followUpDate) && !DATE_RE.test(t(d.followUpDate))) bad.push("Follow-up date");
  return bad;
}

/** Trim, drop blanks and repeats (ignoring case), keep first spelling and order. */
export function cleanList(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const s = t(v).replace(/\s+/g, " ");
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    out.push(s);
  }
  return out;
}

/** Integration needs with blank kinds dropped, kinds merged, and tools cleaned. */
export function cleanIntegrations(list: IntegrationNeed[]): IntegrationNeed[] {
  const byKind = new Map<string, IntegrationNeed>();
  for (const item of list) {
    const kind = t(item.kind).replace(/\s+/g, " ");
    if (!kind) continue;
    const key = kind.toLowerCase();
    const existing = byKind.get(key);
    if (existing) existing.tools = cleanList([...existing.tools, ...item.tools]);
    else byKind.set(key, { kind, tools: cleanList(item.tools) });
  }
  return [...byKind.values()];
}

export function salesIntakeFromDraft(d: SalesLeadDraft): SalesIntake {
  return {
    industry: t(d.industry),
    leadSource: t(d.leadSource),
    salesAgent: { name: t(d.salesAgent?.name), userId: d.salesAgent?.userId ?? null },
    area: orNull(d.area),
    teamSize: orNull(d.teamSize),
    integrations: cleanIntegrations(d.integrations),
    needs: cleanList(d.needs),
    nextStep: orNull(d.nextStep),
    followUpDate: orNull(d.followUpDate),
  };
}

/** Read `meta.sales_intake` back, tolerating anything missing or malformed. */
export function readSalesIntake(meta: unknown): SalesIntake | null {
  const raw = (meta as { sales_intake?: unknown } | null)?.sales_intake as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== "object") return null;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const strs = (v: unknown) => (Array.isArray(v) ? cleanList(v.filter((x): x is string => typeof x === "string")) : []);
  const agent = raw.salesAgent as Record<string, unknown> | undefined;
  const integrations = Array.isArray(raw.integrations)
    ? cleanIntegrations(
        raw.integrations
          .filter((i): i is Record<string, unknown> => !!i && typeof i === "object")
          .map((i) => ({ kind: str(i.kind) ?? "", tools: strs(i.tools) })),
      )
    : [];
  return {
    industry: str(raw.industry) ?? "",
    leadSource: str(raw.leadSource) ?? "",
    salesAgent: { name: str(agent?.name) ?? "", userId: str(agent?.userId) },
    area: str(raw.area),
    teamSize: str(raw.teamSize),
    integrations,
    needs: strs(raw.needs),
    nextStep: str(raw.nextStep),
    followUpDate: str(raw.followUpDate),
  };
}

/** Defaults first, then anything else the workspace has used, alphabetically. */
export function mergeOptions(defaults: string[], used: Array<string | null | undefined>): string[] {
  const base = cleanList(defaults);
  const known = new Set(base.map((s) => s.toLowerCase()));
  const extra = cleanList(used).filter((s) => !known.has(s.toLowerCase()));
  return [...base, ...extra.sort((a, b) => a.localeCompare(b))];
}

/** Integration kinds with their tools: the workspace's list plus every kind and tool used on its leads. */
export function mergeIntegrationKinds(base: IntegrationNeed[], used: IntegrationNeed[]): IntegrationNeed[] {
  const merged = cleanIntegrations(base).map((k) => ({ kind: k.kind, tools: [...k.tools] }));
  for (const u of cleanIntegrations(used)) {
    const hit = merged.find((m) => m.kind.toLowerCase() === u.kind.toLowerCase());
    if (hit) hit.tools = mergeOptions(hit.tools, u.tools);
    else merged.push({ kind: u.kind, tools: mergeOptions([], u.tools) });
  }
  return merged;
}

export interface SalesIntakeOptions {
  industries: string[];
  leadSources: string[];
  teamSizes: string[];
  needs: string[];
  integrationKinds: IntegrationNeed[];
  salesAgents: SalesAgentRef[];
  /** The signed-in user, pre-filled as the sales agent. */
  me: SalesAgentRef | null;
  /** The workspace's own lists as stored (for editing). */
  lists: SalesIntakeLists;
}

/** The workspace's lists, then whatever its earlier leads used that the lists don't have. */
export function buildSalesIntakeOptions(
  usedIntakes: SalesIntake[],
  members: SalesAgentRef[],
  me: SalesAgentRef | null,
  lists: SalesIntakeLists = EMPTY_SALES_INTAKE_LISTS,
): SalesIntakeOptions {
  const agents: SalesAgentRef[] = [];
  const seen = new Set<string>();
  const addAgent = (a: SalesAgentRef | null) => {
    const name = t(a?.name);
    if (!name) return;
    const key = a?.userId ? `id:${a.userId}` : `name:${name.toLowerCase()}`;
    // A typed name that matches a member's name is that member.
    if (!a?.userId && agents.some((x) => x.name.toLowerCase() === name.toLowerCase())) return;
    if (seen.has(key)) return;
    seen.add(key);
    agents.push({ name, userId: a?.userId ?? null });
  };
  addAgent(me);
  for (const m of [...members].sort((a, b) => a.name.localeCompare(b.name))) addAgent(m);
  for (const i of usedIntakes) addAgent(i.salesAgent);

  return {
    industries: mergeOptions(lists.industries, usedIntakes.map((i) => i.industry)),
    leadSources: mergeOptions(lists.leadSources, usedIntakes.map((i) => i.leadSource)),
    teamSizes: mergeOptions(lists.teamSizes, usedIntakes.map((i) => i.teamSize)),
    needs: mergeOptions(lists.needs, usedIntakes.flatMap((i) => i.needs)),
    integrationKinds: mergeIntegrationKinds(lists.integrationKinds, usedIntakes.flatMap((i) => i.integrations)),
    lists,
    salesAgents: agents,
    me,
  };
}

/** The intake as labelled lines, for the lead's note and anywhere it is read as text. */
export function salesIntakeAsText(i: SalesIntake): string {
  const lines: string[] = [];
  const add = (label: string, value: string | null | undefined) => {
    if (t(value)) lines.push(`${label}: ${t(value)}`);
  };
  add("Industry", i.industry);
  add("Lead source", i.leadSource);
  add("Sales agent", i.salesAgent.name);
  add("Area", i.area);
  add("Team size", i.teamSize);
  if (i.needs.length) add("Needs", i.needs.join(", "));
  for (const g of i.integrations) add(`Integration — ${g.kind}`, g.tools.length ? g.tools.join(", ") : "Yes, tool not known yet");
  add("Next step", i.nextStep);
  add("Follow up on", i.followUpDate);
  return lines.join("\n");
}
