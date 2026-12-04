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
