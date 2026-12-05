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
  outOfHours: string[];
  phoneSetups: string[];
  callAnswerers: string[];
  businessStructures: string[];
  plans: string[];
}

export const EMPTY_SALES_INTAKE_LISTS: SalesIntakeLists = {
  industries: [],
  leadSources: [],
  teamSizes: [],
  needs: [],
  integrationKinds: [],
  outOfHours: [],
  phoneSetups: [],
  callAnswerers: [],
  businessStructures: [],
  plans: [],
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
    outOfHours: strs(r.outOfHours),
    phoneSetups: strs(r.phoneSetups),
    callAnswerers: strs(r.callAnswerers),
    businessStructures: strs(r.businessStructures),
    plans: strs(r.plans),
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

export type YesNoUnsure = "yes" | "no" | "not_sure" | "";

/** How the client's business runs day to day — what's needed to configure and switch on their agent. */
export interface BusinessOperations {
  openingHours: string;
  outOfHours: string;
  businessNumber: string;
  phoneSetup: string;
  canForwardCalls: YesNoUnsure;
  callAnswerer: string;
  callsPerWeek: string;
  missedCallsPerWeek: string;
  transferNumber: string;
  enquiryContact: string;
  appointmentLength: string;
  website: string;
  googleProfile: string;
  decisionMaker: YesNoUnsure;
  /** YYYY-MM-DD */
  goLiveDate: string;
}

export const EMPTY_OPERATIONS: BusinessOperations = {
  openingHours: "",
  outOfHours: "",
  businessNumber: "",
  phoneSetup: "",
  canForwardCalls: "",
  callAnswerer: "",
  callsPerWeek: "",
  missedCallsPerWeek: "",
  transferNumber: "",
  enquiryContact: "",
  appointmentLength: "",
  website: "",
  googleProfile: "",
  decisionMaker: "",
  goLiveDate: "",
};

const YES_NO = new Set(["yes", "no", "not_sure"]);

/** Trimmed, with unknown answers dropped and counts kept to digits. */
export function cleanOperations(raw: unknown): BusinessOperations {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const str = (k: keyof BusinessOperations) => (typeof r[k] === "string" ? (r[k] as string).trim().replace(/\s+/g, " ") : "");
  const yn = (k: keyof BusinessOperations): YesNoUnsure => (YES_NO.has(str(k)) ? (str(k) as YesNoUnsure) : "");
  const count = (k: keyof BusinessOperations) => str(k).replace(/[^\d]/g, "").slice(0, 7);
  const date = str("goLiveDate");
  return {
    openingHours: str("openingHours"),
    outOfHours: str("outOfHours"),
    businessNumber: str("businessNumber"),
    phoneSetup: str("phoneSetup"),
    canForwardCalls: yn("canForwardCalls"),
    callAnswerer: str("callAnswerer"),
    callsPerWeek: count("callsPerWeek"),
    missedCallsPerWeek: count("missedCallsPerWeek"),
    transferNumber: str("transferNumber"),
    enquiryContact: str("enquiryContact"),
    appointmentLength: str("appointmentLength"),
    website: str("website"),
    googleProfile: str("googleProfile"),
    decisionMaker: yn("decisionMaker"),
    goLiveDate: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "",
  };
}

/**
 * What still stands between this client and a live agent. Each item is something onboarding
 * would otherwise have to chase: where calls come from, whether they can be forwarded, when the
 * agent is open, where enquiries go, who signs off, and when.
 */
export function deploymentReadiness(
  ops: BusinessOperations,
  pricing?: PricingDetails,
): { ready: string[]; missing: string[] } {
  const checks: Array<[string, boolean]> = [
    // Only checked when pricing was captured on this form — the agent needs to know what's offered.
    ...(pricing ? ([["Services listed", pricing.services.length > 0]] as Array<[string, boolean]>) : []),
    ["Opening hours", Boolean(ops.openingHours)],
    ["Business number", Boolean(ops.businessNumber)],
    ["Call forwarding confirmed", ops.canForwardCalls === "yes"],
    ["Where to send enquiries", Boolean(ops.enquiryContact)],
    ["Decision maker on board", ops.decisionMaker === "yes"],
    ["Go-live date", Boolean(ops.goLiveDate)],
  ];
  return {
    ready: checks.filter(([, ok]) => ok).map(([label]) => label),
    missing: checks.filter(([, ok]) => !ok).map(([label]) => label),
  };
}

/** The client's own business, as registered and run. */
export interface BusinessDetails {
  structure: string;
  companyNumber: string;
  vatRegistered: YesNoUnsure;
  businessAddress: string;
  yearsTrading: string;
  locations: string;
}

export const EMPTY_BUSINESS: BusinessDetails = {
  structure: "",
  companyNumber: "",
  vatRegistered: "",
  businessAddress: "",
  yearsTrading: "",
  locations: "",
};

/** One of the client's services and what they charge for it — free text, in their own currency. */
export interface ServicePrice {
  service: string;
  price: string;
  notes: string;
}

/** How the client prices their work, and whether their agent may say so to callers. */
export interface PricingDetails {
  services: ServicePrice[];
  notes: string;
  agentMayQuote: YesNoUnsure;
}

export const EMPTY_PRICING: PricingDetails = { services: [], notes: "", agentMayQuote: "" };

/** What we're proposing to the client. Amounts are free text, in whatever currency was quoted. */
export interface Proposal {
  plan: string;
  monthlyPrice: string;
  setupFee: string;
  contractLength: string;
}

export const EMPTY_PROPOSAL: Proposal = { plan: "", monthlyPrice: "", setupFee: "", contractLength: "" };

const oneLine = (v: unknown, max = 300) => (typeof v === "string" ? v.trim().replace(/\s+/g, " ").slice(0, max) : "");
const yesNo = (v: unknown): YesNoUnsure => (typeof v === "string" && YES_NO.has(v.trim()) ? (v.trim() as YesNoUnsure) : "");

export function cleanBusiness(raw: unknown): BusinessDetails {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    structure: oneLine(r.structure, 120),
    companyNumber: oneLine(r.companyNumber, 40),
    vatRegistered: yesNo(r.vatRegistered),
    businessAddress: oneLine(r.businessAddress, 400),
    yearsTrading: oneLine(r.yearsTrading, 20).replace(/[^\d.]/g, ""),
    locations: oneLine(r.locations, 20).replace(/[^\d]/g, ""),
  };
}

/** Services with a name, de-duplicated by name (last price wins). */
export function cleanPricing(raw: unknown): PricingDetails {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const byName = new Map<string, ServicePrice>();
  for (const item of Array.isArray(r.services) ? r.services : []) {
    if (!item || typeof item !== "object") continue;
    const it = item as Record<string, unknown>;
    const service = oneLine(it.service, 200);
    if (!service) continue;
    byName.set(service.toLowerCase(), { service, price: oneLine(it.price, 120), notes: oneLine(it.notes, 300) });
  }
  return { services: [...byName.values()], notes: oneLine(r.notes, 1000), agentMayQuote: yesNo(r.agentMayQuote) };
}

export function cleanProposal(raw: unknown): Proposal {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    plan: oneLine(r.plan, 120),
    monthlyPrice: oneLine(r.monthlyPrice, 60),
    setupFee: oneLine(r.setupFee, 60),
    contractLength: oneLine(r.contractLength, 60),
  };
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
  operations: BusinessOperations;
  business: BusinessDetails;
  pricing: PricingDetails;
  proposal: Proposal;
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
  operations: BusinessOperations;
  business: BusinessDetails;
  pricing: PricingDetails;
  proposal: Proposal;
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
    operations: { ...EMPTY_OPERATIONS },
    business: { ...EMPTY_BUSINESS },
    pricing: { ...EMPTY_PRICING, services: [] },
    proposal: { ...EMPTY_PROPOSAL },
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
  const ops = d.operations ?? EMPTY_OPERATIONS;
  if (t(ops.goLiveDate) && !DATE_RE.test(t(ops.goLiveDate))) bad.push("Go-live date");
  if (t(ops.callsPerWeek) && !/^\d+$/.test(t(ops.callsPerWeek))) bad.push("Calls per week");
  if (t(ops.missedCallsPerWeek) && !/^\d+$/.test(t(ops.missedCallsPerWeek))) bad.push("Missed calls per week");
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
    operations: cleanOperations(d.operations),
    business: cleanBusiness(d.business),
    pricing: cleanPricing(d.pricing),
    proposal: cleanProposal(d.proposal),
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
    operations: cleanOperations(raw.operations),
    business: cleanBusiness(raw.business),
    pricing: cleanPricing(raw.pricing),
    proposal: cleanProposal(raw.proposal),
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
  businessStructures: string[];
  plans: string[];
  outOfHours: string[];
  phoneSetups: string[];
  callAnswerers: string[];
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
    outOfHours: mergeOptions(lists.outOfHours, usedIntakes.map((i) => i.operations.outOfHours)),
    phoneSetups: mergeOptions(lists.phoneSetups, usedIntakes.map((i) => i.operations.phoneSetup)),
    callAnswerers: mergeOptions(lists.callAnswerers, usedIntakes.map((i) => i.operations.callAnswerer)),
    businessStructures: mergeOptions(lists.businessStructures, usedIntakes.map((i) => i.business.structure)),
    plans: mergeOptions(lists.plans, usedIntakes.map((i) => i.proposal.plan)),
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
  const o = i.operations;
  const yn = (v: YesNoUnsure) => (v === "yes" ? "Yes" : v === "no" ? "No" : v === "not_sure" ? "Not sure" : "");
  add("Opening hours", o.openingHours);
  add("Out of hours", o.outOfHours);
  add("Business number", o.businessNumber);
  add("Phone setup", o.phoneSetup);
  add("Can forward calls", yn(o.canForwardCalls));
  add("Answers calls now", o.callAnswerer);
  add("Calls per week", o.callsPerWeek);
  add("Missed calls per week", o.missedCallsPerWeek);
  add("Urgent transfer number", o.transferNumber);
  add("Send enquiries to", o.enquiryContact);
  add("Appointment length", o.appointmentLength);
  add("Website", o.website);
  add("Google Business Profile", o.googleProfile);
  add("Decision maker", yn(o.decisionMaker));
  add("Target go-live", o.goLiveDate);
  const b = i.business;
  add("Business structure", b.structure);
  add("Company number", b.companyNumber);
  add("VAT registered", yn(b.vatRegistered));
  add("Business address", b.businessAddress);
  add("Years trading", b.yearsTrading);
  add("Locations", b.locations);
  for (const sp of i.pricing.services) add(`Price — ${sp.service}`, [sp.price, sp.notes].filter(Boolean).join(" · ") || "not given");
  add("Pricing notes", i.pricing.notes);
  add("Agent may quote prices", yn(i.pricing.agentMayQuote));
  const pr = i.proposal;
  add("Proposed plan", pr.plan);
  add("Monthly price", pr.monthlyPrice);
  add("Set-up fee", pr.setupFee);
  add("Contract length", pr.contractLength);
  return lines.join("\n");
}
