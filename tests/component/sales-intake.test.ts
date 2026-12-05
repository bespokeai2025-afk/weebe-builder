import { describe, expect, it } from "vitest";

import {
  buildSalesIntakeOptions,
  readSalesIntakeLists,
  cleanIntegrations,
  emptySalesLeadDraft,
  invalidSalesLeadFields,
  missingSalesLeadFields,
  readSalesIntake,
  salesIntakeAsText,
  salesIntakeFromDraft,
  type SalesLeadDraft,
} from "@/lib/leads/sales-intake.shared";

const filled = (over: Partial<SalesLeadDraft> = {}): SalesLeadDraft => ({
  ...emptySalesLeadDraft({ name: "Priya Shah", userId: "00000000-0000-4000-8000-000000000001" }),
  full_name: "Dave Jones",
  phone: "07700 900123",
  company_name: "Jones Plumbing Ltd",
  industry: "Plumbing & heating",
  leadSource: "Referral",
  ...over,
});

describe("Add Lead required fields", () => {
  it("needs contact name, mobile, business, industry, source and sales agent", () => {
    expect(missingSalesLeadFields(emptySalesLeadDraft())).toEqual([
      "Contact name",
      "Mobile number",
      "Business name",
      "Industry",
      "Lead source",
      "Sales agent",
    ]);
    expect(missingSalesLeadFields(filled())).toEqual([]);
  });

  it("treats a too-short number or a blank-name agent as missing", () => {
    expect(missingSalesLeadFields(filled({ phone: "123" }))).toEqual(["Mobile number"]);
    expect(missingSalesLeadFields(filled({ salesAgent: { name: "  ", userId: null } }))).toEqual(["Sales agent"]);
  });

  it("checks the optional email and date only when filled", () => {
    expect(invalidSalesLeadFields(filled())).toEqual([]);
    expect(invalidSalesLeadFields(filled({ email: "dave@", followUpDate: "next week" }))).toEqual(["Email", "Follow-up date"]);
  });
});

describe("the saved details", () => {
  it("trims, drops empty integration kinds and merges repeated ones and tools", () => {
    expect(
      cleanIntegrations([
        { kind: " Calendar ", tools: ["Google Calendar", "google calendar"] },
        { kind: "", tools: ["x"] },
        { kind: "calendar", tools: ["Outlook / Microsoft 365"] },
        { kind: "CRM", tools: [] },
      ]),
    ).toEqual([
      { kind: "Calendar", tools: ["Google Calendar", "Outlook / Microsoft 365"] },
      { kind: "CRM", tools: [] },
    ]);
  });

  it("round-trips through meta and reads as text", () => {
    const intake = salesIntakeFromDraft(
      filled({ needs: ["Book appointments / site visits"], integrations: [{ kind: "CRM", tools: ["HubSpot"] }], area: " Leeds " }),
    );
    expect(readSalesIntake({ sales_intake: JSON.parse(JSON.stringify(intake)) })).toEqual(intake);
    expect(intake.area).toBe("Leeds");
    const text = salesIntakeAsText(intake);
    expect(text).toContain("Industry: Plumbing & heating");
    expect(text).toContain("Integration — CRM: HubSpot");
    expect(text).toContain("Sales agent: Priya Shah");
  });

  it("ignores missing or malformed meta", () => {
    expect(readSalesIntake(null)).toBeNull();
    expect(readSalesIntake({})).toBeNull();
    expect(readSalesIntake({ sales_intake: { needs: "x", integrations: [null, { kind: 3 }] } })).toMatchObject({
      industry: "",
      needs: [],
      integrations: [],
    });
  });
});

describe("option lists", () => {
  const used = [
    salesIntakeFromDraft(
      filled({
        industry: "Bakery",
        leadSource: "referral",
        salesAgent: { name: "Tom (freelance)", userId: null },
        needs: ["Answer the phone in Welsh"],
        integrations: [
          { kind: "CRM", tools: ["Capsule"] },
          { kind: "Stock control", tools: ["Unleashed"] },
        ],
      }),
    ),
  ];
  const me = { name: "Priya Shah", userId: "00000000-0000-4000-8000-000000000001" };
  // The workspace's own lists, as stored in workspace_settings.sales_intake_options.
  const lists = readSalesIntakeLists({
    industries: ["Retail", "Professional services", "retail"],
    leadSources: ["Referral", "Website"],
    integrationKinds: [{ kind: "CRM", tools: ["HubSpot"] }, { kind: "Calendar", tools: [] }],
    junk: 1,
  });
  const opts = buildSalesIntakeOptions(used, [{ name: "Alex Bell", userId: "00000000-0000-4000-8000-000000000002" }, me], me, lists);

  it("ships no lists of its own: a workspace with none starts empty and learns from its leads", () => {
    const bare = buildSalesIntakeOptions([], [], null);
    expect(bare.industries).toEqual([]);
    expect(bare.integrationKinds).toEqual([]);
    expect(buildSalesIntakeOptions(used, [], null).industries).toEqual(["Bakery"]);
  });

  it("offers the workspace's list first, then values typed on earlier leads, without repeating one in another case", () => {
    expect(lists.industries).toEqual(["Retail", "Professional services"]);
    expect(opts.industries).toEqual(["Retail", "Professional services", "Bakery"]);
    expect(opts.leadSources.filter((s) => s.toLowerCase() === "referral")).toEqual(["Referral"]);
    expect(opts.needs).toEqual(["Answer the phone in Welsh"]);
  });

  it("adds new tools to a listed kind and new kinds after the listed ones", () => {
    expect(opts.integrationKinds.map((k) => k.kind)).toEqual(["CRM", "Calendar", "Stock control"]);
    expect(opts.integrationKinds[0]!.tools).toEqual(["HubSpot", "Capsule"]);
    expect(opts.integrationKinds.at(-1)).toEqual({ kind: "Stock control", tools: ["Unleashed"] });
  });

  it("lists the signed-in user first, then members, then names typed before — each once", () => {
    expect(opts.salesAgents.map((a) => a.name)).toEqual(["Priya Shah", "Alex Bell", "Tom (freelance)"]);
    expect(opts.salesAgents[2]!.userId).toBeNull();
  });
});

import { parseIntegrationLines } from "@/components/leads/SalesIntakeListsDialog";

describe("editing the integration list", () => {
  it('reads "Kind: tool, tool" lines, merging repeats', () => {
    expect(parseIntegrationLines("Calendar: Google Calendar, Outlook\nCRM\n\ncalendar: Cal.com\n: orphan")).toEqual([
      { kind: "Calendar", tools: ["Google Calendar", "Outlook", "Cal.com"] },
      { kind: "CRM", tools: [] },
    ]);
  });
});

import { cleanOperations, deploymentReadiness, EMPTY_OPERATIONS } from "@/lib/leads/sales-intake.shared";

describe("how the client operates", () => {
  it("is cleaned: trimmed, counts as digits, only known yes/no answers, a real date", () => {
    expect(
      cleanOperations({
        openingHours: "  Mon–Fri   8–5 ",
        callsPerWeek: "about 40",
        canForwardCalls: "maybe",
        decisionMaker: "yes",
        goLiveDate: "next week",
        junk: "x",
      }),
    ).toEqual({ ...EMPTY_OPERATIONS, openingHours: "Mon–Fri 8–5", callsPerWeek: "40", decisionMaker: "yes" });
  });

  it("says what's still needed to go live", () => {
    expect(deploymentReadiness(EMPTY_OPERATIONS).ready).toEqual([]);
    const r = deploymentReadiness({
      ...EMPTY_OPERATIONS,
      openingHours: "Mon–Fri 8–5",
      businessNumber: "0113 496 0000",
      canForwardCalls: "not_sure",
      enquiryContact: "office@example.com",
    });
    expect(r.ready).toEqual(["Opening hours", "Business number", "Where to send enquiries"]);
    expect(r.missing).toEqual(["Call forwarding confirmed", "Decision maker on board", "Go-live date"]);
  });

  it("is saved with the lead, read back, and checked on the form", () => {
    const d = filled({ operations: { ...EMPTY_OPERATIONS, openingHours: "9–5", canForwardCalls: "yes", goLiveDate: "2026-12-20" } });
    const intake = salesIntakeFromDraft(d);
    expect(readSalesIntake({ sales_intake: JSON.parse(JSON.stringify(intake)) })?.operations).toEqual(intake.operations);
    expect(salesIntakeAsText(intake)).toContain("Can forward calls: Yes");
    expect(invalidSalesLeadFields(filled({ operations: { ...EMPTY_OPERATIONS, goLiveDate: "soon", callsPerWeek: "lots" } }))).toEqual([
      "Go-live date",
      "Calls per week",
    ]);
  });

  it("reads old leads saved before these fields existed", () => {
    expect(readSalesIntake({ sales_intake: { industry: "Retail" } })?.operations).toEqual(EMPTY_OPERATIONS);
  });

  it("offers the workspace's own lists for the dropdowns", () => {
    const opts = buildSalesIntakeOptions([], [], null, readSalesIntakeLists({ phoneSetups: ["Mobile", "VoIP"] }));
    expect(opts.phoneSetups).toEqual(["Mobile", "VoIP"]);
    expect(opts.outOfHours).toEqual([]);
  });
});

import { cleanBusiness, cleanPricing, cleanProposal, EMPTY_BUSINESS, EMPTY_PRICING, EMPTY_PROPOSAL } from "@/lib/leads/sales-intake.shared";

describe("business details, services & prices, and our proposal", () => {
  it("cleans business details: numbers stay numbers, yes/no only from the known answers", () => {
    expect(cleanBusiness({ structure: " Limited company ", yearsTrading: "about 8 years", locations: "2 vans", vatRegistered: "y" })).toEqual({
      ...EMPTY_BUSINESS,
      structure: "Limited company",
      yearsTrading: "8",
      locations: "2",
    });
  });

  it("keeps each service once, drops blank rows, and keeps prices as typed — any currency", () => {
    expect(
      cleanPricing({
        services: [
          { service: "Boiler service", price: "£80", notes: "" },
          { service: "", price: "£10" },
          { service: "Rewire", price: "from ₹40,000", notes: "3-bed house" },
          { service: "boiler service", price: "£85", notes: "inc. VAT" },
        ],
        notes: "Free quotes",
        agentMayQuote: "no",
      }),
    ).toEqual({
      services: [
        { service: "boiler service", price: "£85", notes: "inc. VAT" },
        { service: "Rewire", price: "from ₹40,000", notes: "3-bed house" },
      ],
      notes: "Free quotes",
      agentMayQuote: "no",
    });
  });

  it("counts services towards being ready to deploy when pricing was captured", () => {
    expect(deploymentReadiness(EMPTY_OPERATIONS, EMPTY_PRICING).missing).toContain("Services listed");
    expect(deploymentReadiness(EMPTY_OPERATIONS, cleanPricing({ services: [{ service: "Tiling" }] })).ready).toEqual(["Services listed"]);
    expect(deploymentReadiness(EMPTY_OPERATIONS).missing).not.toContain("Services listed");
  });

  it("is saved with the lead and read back, and old leads read as empty", () => {
    const d = filled({
      business: { ...EMPTY_BUSINESS, companyNumber: "01234567" },
      pricing: { services: [{ service: "Skim", price: "£250", notes: "per room" }], notes: "", agentMayQuote: "yes" },
      proposal: { ...EMPTY_PROPOSAL, plan: "Growth", monthlyPrice: "£199" },
    });
    const intake = salesIntakeFromDraft(d);
    const back = readSalesIntake({ sales_intake: JSON.parse(JSON.stringify(intake)) });
    expect(back?.pricing.services).toEqual([{ service: "Skim", price: "£250", notes: "per room" }]);
    expect(back?.proposal).toEqual(cleanProposal({ plan: "Growth", monthlyPrice: "£199" }));
    expect(salesIntakeAsText(intake)).toContain("Price — Skim: £250 · per room");
    const old = readSalesIntake({ sales_intake: { industry: "Retail" } });
    expect([old?.business, old?.pricing, old?.proposal]).toEqual([EMPTY_BUSINESS, EMPTY_PRICING, EMPTY_PROPOSAL]);
  });
});
