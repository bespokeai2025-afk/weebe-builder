import { describe, expect, it, vi } from "vitest";

vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: {} }));

import {
  answersAsText,
  cleanFormValues,
  invalidFields,
  missingRequiredFields,
  splitMulti,
  type FormField,
} from "@/lib/client-forms/client-forms.shared";
import { tradesOnboardingFields, UK_TRADES, WEB_FORM_PRESETS } from "@/lib/client-forms/web-form-presets.shared";
import { leadFromSubmission } from "@/lib/client-forms/client-form-leads.server";

const fields = tradesOnboardingFields();
const byName = (n: string) => fields.find((f) => f.name === n)!;

describe("the trades onboarding form", () => {
  it("has unique field keys, every field in a section, and options for every choice", () => {
    expect(new Set(fields.map((f) => f.name)).size).toBe(fields.length);
    expect(fields.every((f) => f.section)).toBe(true);
    for (const f of fields) {
      if (["select", "radio", "multiselect"].includes(f.type)) expect(f.options?.length).toBeGreaterThan(1);
    }
  });

  it("offers the UK trades, ending with Other", () => {
    expect(UK_TRADES.length).toBeGreaterThan(40);
    expect(new Set(UK_TRADES).size).toBe(UK_TRADES.length);
    expect(UK_TRADES.at(-1)).toBe("Other");
    expect(byName("primary_trade").options).toContain("Electrician");
  });

  it("maps the contact onto a lead — name, email, phone and company", () => {
    expect(fields.filter((f) => f.leadField).map((f) => f.leadField).sort()).toEqual(["company_name", "email", "full_name", "phone"]);
    expect(WEB_FORM_PRESETS[0]!.settings).toMatchObject({ addToPipeline: true, pipelineStage: "lead" });
  });
});

describe("web form answers", () => {
  it("keeps multi-choice answers that are real options, once each, one per line", () => {
    const v = cleanFormValues(fields, { working_days: ["Monday", "Funday", "Monday", "Friday"] });
    expect(splitMulti(v.working_days)).toEqual(["Monday", "Friday"]);
    expect(cleanFormValues(fields, { working_days: "Saturday\nSunday" }).working_days).toBe("Saturday\nSunday");
  });

  it("checks emails, phone numbers and dates", () => {
    const f: FormField[] = [
      { name: "e", label: "Email", type: "email", page: 0 },
      { name: "p", label: "Mobile", type: "tel", page: 0 },
      { name: "d", label: "Start", type: "date", page: 0 },
    ];
    expect(invalidFields(f, { e: "ada@example.co.uk", p: "07700 900123", d: "2026-12-04" })).toEqual([]);
    expect(invalidFields(f, { e: "ada@", p: "call me", d: "4th Dec" })).toEqual(["Email", "Mobile", "Start"]);
  });

  it("requires the confirmation box and the main details", () => {
    const missing = missingRequiredFields(fields, {});
    expect(missing).toContain(byName("confirm_details").label);
    expect(missing).toContain("Business name");
    expect(missing).not.toContain("Website");
  });

  it("reads back as labelled text under each section, for the lead's note", () => {
    const text = answersAsText(fields, {
      business_name: "Spark Bros Ltd",
      working_days: "Monday\nTuesday",
      confirm_details: true,
    });
    expect(text).toContain("Your business\nBusiness name: Spark Bros Ltd");
    expect(text).toContain("Working days: Monday, Tuesday");
    expect(text).toMatch(/I confirm .*: Yes/);
  });
});

describe("a submission as a lead", () => {
  it("takes the mapped answers, then falls back to who the link was sent to", () => {
    expect(
      leadFromSubmission(
        fields,
        { contact_name: "Ada Lovelace", contact_email: "Ada@Example.com", contact_mobile: "07700 900123" },
        { name: "Ada L", email: "other@example.com", company: "Spark Bros Ltd" },
      ),
    ).toEqual({ full_name: "Ada Lovelace", email: "ada@example.com", phone: "07700 900123", company_name: "Spark Bros Ltd" });
    expect(leadFromSubmission(fields, {}, { name: "Bob", email: null })).toEqual({
      full_name: "Bob",
      email: null,
      phone: null,
      company_name: null,
    });
  });
});
