/**
 * Add Lead form: the option lists and creating the lead.
 *
 * Handlers load sales-intake.server with `await import()` — this file is also bundled for the
 * browser, and a static import of server code would drag node-only modules into it.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

import { STARTING_STAGES, invalidSalesLeadFields, missingSalesLeadFields, type SalesLeadDraft } from "./sales-intake.shared";

export const getSalesIntakeOptions = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { workspaceId, userId } = context;
    if (!workspaceId) throw new Error("No active workspace");
    const { getSalesIntakeOptionsCore } = await import("./sales-intake.server");
    return getSalesIntakeOptionsCore(workspaceId, userId);
  });

const text = (max: number) => z.string().max(max).default("");
const list = z.array(z.string().max(120)).max(50).default([]);

const draftSchema = z.object({
  full_name: text(200),
  phone: text(40),
  email: text(254),
  company_name: text(200),
  industry: text(120),
  leadSource: text(120),
  salesAgent: z.object({ name: z.string().max(200), userId: z.string().uuid().nullable() }).nullable(),
  area: text(200),
  teamSize: text(60),
  integrations: z.array(z.object({ kind: z.string().max(120), tools: list })).max(30).default([]),
  needs: list,
  nextStep: text(500),
  followUpDate: text(10),
  stage: z.enum(STARTING_STAGES).default("lead"),
  notes: text(5000),
  operations: z
    .object({
      openingHours: text(300),
      outOfHours: text(200),
      businessNumber: text(40),
      phoneSetup: text(120),
      canForwardCalls: z.enum(["yes", "no", "not_sure", ""]).default(""),
      callAnswerer: text(120),
      callsPerWeek: text(10),
      missedCallsPerWeek: text(10),
      transferNumber: text(40),
      enquiryContact: text(254),
      appointmentLength: text(60),
      website: text(300),
      googleProfile: text(500),
      decisionMaker: z.enum(["yes", "no", "not_sure", ""]).default(""),
      goLiveDate: text(10),
    })
    .default({}),
  business: z
    .object({
      structure: text(120),
      companyNumber: text(40),
      vatRegistered: z.enum(["yes", "no", "not_sure", ""]).default(""),
      businessAddress: text(400),
      yearsTrading: text(20),
      locations: text(20),
    })
    .default({}),
  pricing: z
    .object({
      services: z.array(z.object({ service: text(200), price: text(120), notes: text(300) })).max(100).default([]),
      notes: text(1000),
      agentMayQuote: z.enum(["yes", "no", "not_sure", ""]).default(""),
    })
    .default({}),
  proposal: z
    .object({ plan: text(120), monthlyPrice: text(60), setupFee: text(60), contractLength: text(60) })
    .default({}),
});

export const createSalesLead = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: unknown) =>
    z.object({ draft: draftSchema, allowDuplicate: z.boolean().default(false) }).parse(input),
  )
  .handler(async ({ context, data }) => {
    const { supabase, workspaceId, userId } = context;
    if (!workspaceId) throw new Error("No active workspace");
    const draft = data.draft as SalesLeadDraft;
    const missing = missingSalesLeadFields(draft);
    if (missing.length) throw new Error(`Fill in: ${missing.join(", ")}`);
    const invalid = invalidSalesLeadFields(draft);
    if (invalid.length) throw new Error(`Check: ${invalid.join(", ")}`);
    const { createSalesLeadCore } = await import("./sales-intake.server");
    return createSalesLeadCore(supabase, workspaceId, userId, draft, data.allowDuplicate);
  });

export const saveSalesIntakeLists = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: unknown) =>
    z
      .object({
        industries: z.array(z.string().max(120)).max(300),
        leadSources: z.array(z.string().max(120)).max(300),
        teamSizes: z.array(z.string().max(60)).max(50),
        needs: z.array(z.string().max(120)).max(300),
        integrationKinds: z
          .array(z.object({ kind: z.string().max(120), tools: z.array(z.string().max(120)).max(100) }))
          .max(100),
        outOfHours: z.array(z.string().max(200)).max(50).default([]),
        phoneSetups: z.array(z.string().max(120)).max(50).default([]),
        callAnswerers: z.array(z.string().max(120)).max(50).default([]),
        businessStructures: z.array(z.string().max(120)).max(50).default([]),
        plans: z.array(z.string().max(120)).max(50).default([]),
      })
      .parse(input),
  )
  .handler(async ({ context, data }) => {
    const { workspaceId, userId } = context;
    if (!workspaceId) throw new Error("No active workspace");
    const { saveSalesIntakeListsCore } = await import("./sales-intake.server");
    return saveSalesIntakeListsCore(workspaceId, userId, data);
  });
