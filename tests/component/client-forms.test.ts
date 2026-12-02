import { describe, expect, it } from "vitest";
import { PDFDocument, PDFName, PDFString } from "pdf-lib";

import {
  applyFieldEdits,
  cleanFormValues,
  labelsForFieldNames,
  linkIsOpen,
  missingRequiredFields,
  type FormField,
} from "@/lib/client-forms/client-forms.shared";
import { fillPdfForm, looksLikePdf, readPdfFormFields } from "@/lib/client-forms/pdf-form-fields.server";

/** A two-page fillable PDF shaped like the onboarding packs: text, long text, ticks, a dropdown. */
async function samplePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const p1 = doc.addPage([600, 800]);
  const p2 = doc.addPage([600, 800]);
  const form = doc.getForm();

  const company = form.createTextField("from_company");
  company.addToPage(p1, { x: 50, y: 700, width: 200, height: 20 });
  company.setText("Webespoke AI Ltd");
  company.enableRequired();

  const currency = form.createTextField("currency");
  currency.addToPage(p1, { x: 300, y: 702, width: 100, height: 20 }); // same row, to the right

  const notes = form.createTextField("notes_payment_terms");
  notes.enableMultiline();
  notes.addToPage(p1, { x: 50, y: 500, width: 400, height: 60 });
  notes.acroField.dict.set(PDFName.of("TU"), PDFString.of("Notes / payment terms"));

  for (let i = 1; i <= 2; i++) {
    const cb = form.createCheckBox(`we_create_${i}`);
    cb.addToPage(p2, { x: 50, y: 700 - i * 30, width: 12, height: 12 });
  }
  const faq = form.createTextField("faq_question_1");
  faq.addToPage(p2, { x: 50, y: 500, width: 300, height: 20 });

  const plan = form.createDropdown("package");
  plan.addOptions(["Lite", "Enterprise"]);
  plan.addToPage(p2, { x: 50, y: 400, width: 150, height: 20 });

  return doc.save();
}

describe("reading a fillable PDF", () => {
  it("finds every field, on its page, top to bottom then left to right", async () => {
    const { pageCount, fields } = await readPdfFormFields(await samplePdf());
    expect(pageCount).toBe(2);
    expect(fields.map((f) => [f.name, f.page])).toEqual([
      ["from_company", 0],
      ["currency", 0],
      ["notes_payment_terms", 0],
      ["we_create_1", 1],
      ["we_create_2", 1],
      ["faq_question_1", 1],
      ["package", 1],
    ]);
  });

  it("carries the field's own settings across", async () => {
    const { fields } = await readPdfFormFields(await samplePdf());
    const by = Object.fromEntries(fields.map((f) => [f.name, f]));
    expect(by.from_company).toMatchObject({ type: "text", required: true, defaultValue: "Webespoke AI Ltd" });
    expect(by.notes_payment_terms).toMatchObject({ multiline: true, label: "Notes / payment terms" });
    expect(by.we_create_1.type).toBe("checkbox");
    expect(by.package).toMatchObject({ type: "select", options: ["Lite", "Enterprise"] });
  });

  it("labels fields from their names, keeping numbers that tell them apart", async () => {
    const { fields } = await readPdfFormFields(await samplePdf());
    const label = Object.fromEntries(fields.map((f) => [f.name, f.label]));
    expect(label.from_company).toBe("From company");
    expect(label.faq_question_1).toBe("Faq question"); // the only one, so its index goes
    expect(label.we_create_1).toBe("We create 1"); // two share the stem, so each keeps its number
    expect(label.we_create_2).toBe("We create 2");
  });

  it("returns no fields for a plain PDF", async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    expect((await readPdfFormFields(await doc.save())).fields).toEqual([]);
  });
});

describe("writing answers back", () => {
  it("fills the original PDF and keeps it fillable", async () => {
    const filled = await fillPdfForm(await samplePdf(), {
      from_company: "Acme Homes Ltd",
      notes_payment_terms: "Net 30.\nBank transfer only.",
      we_create_2: true,
      package: "Enterprise",
    });
    expect(looksLikePdf(filled)).toBe(true);
    const form = (await PDFDocument.load(filled)).getForm();
    expect(form.getTextField("from_company").getText()).toBe("Acme Homes Ltd");
    expect(form.getTextField("notes_payment_terms").getText()).toBe("Net 30.\nBank transfer only.");
    expect(form.getCheckBox("we_create_1").isChecked()).toBe(false);
    expect(form.getCheckBox("we_create_2").isChecked()).toBe(true);
    expect(form.getDropdown("package").getSelected()).toEqual(["Enterprise"]);
  });

  it("does not fail on characters the PDF font cannot draw", async () => {
    const filled = await fillPdfForm(await samplePdf(), { currency: "₹ INR — 日本" });
    const text = (await PDFDocument.load(filled)).getForm().getTextField("currency").getText();
    expect(text).toContain("INR —");
  });

  it("reads a client's completed copy back into answers", async () => {
    const filled = await fillPdfForm(await samplePdf(), { faq_question_1: "Do you work weekends?", we_create_1: true });
    const { fields } = await readPdfFormFields(filled);
    const by = Object.fromEntries(fields.map((f) => [f.name, f.defaultValue]));
    expect(by.faq_question_1).toBe("Do you work weekends?");
    expect(by.we_create_1).toBe(true);
  });
});

describe("answers from the public form", () => {
  const fields: FormField[] = [
    { name: "company", label: "Company", type: "text", page: 0, required: true },
    { name: "notes", label: "Notes", type: "text", page: 0, multiline: true },
    { name: "agree", label: "I agree", type: "checkbox", page: 0, required: true },
    { name: "plan", label: "Plan", type: "select", page: 0, options: ["Lite", "Enterprise"] },
    { name: "office", label: "Office use", type: "text", page: 0, hidden: true },
    { name: "code", label: "Code", type: "text", page: 0, maxLength: 4 },
  ];

  it("keeps only known, visible fields, of the right type", () => {
    const v = cleanFormValues(fields, {
      company: "  Acme  ",
      notes: "line one\nline two\n\n",
      agree: "true",
      plan: "Gold", // not an option
      office: "should not be accepted",
      code: "123456",
      injected: "x",
    });
    expect(v).toEqual({ company: "Acme", notes: "line one\nline two", agree: true, code: "1234" });
  });

  it("names the required fields still empty", () => {
    expect(missingRequiredFields(fields, { company: "Acme" })).toEqual(["I agree"]);
    expect(missingRequiredFields(fields, { company: " ", agree: true })).toEqual(["Company"]);
    expect(missingRequiredFields(fields, { company: "Acme", agree: true })).toEqual([]);
  });

  it("applies label, required and hidden edits by field name only", () => {
    const out = applyFieldEdits(fields, [
      { name: "notes", label: "  Anything else?  ", required: true },
      { name: "nope", label: "ignored" },
      { name: "company", label: "   " }, // blank labels are not applied
    ]);
    expect(out.find((f) => f.name === "notes")).toMatchObject({ label: "Anything else?", required: true });
    expect(out.find((f) => f.name === "company")?.label).toBe("Company");
    expect(out).toHaveLength(fields.length);
  });
});

describe("links", () => {
  it("stop working once revoked or past their expiry", () => {
    const now = Date.parse("2026-12-02T12:00:00Z");
    expect(linkIsOpen({ status: "sent", expires_at: null }, now)).toBe(true);
    expect(linkIsOpen({ status: "submitted", expires_at: "2026-12-10T00:00:00Z" }, now)).toBe(true);
    expect(linkIsOpen({ status: "opened", expires_at: "2026-12-01T00:00:00Z" }, now)).toBe(false);
    expect(linkIsOpen({ status: "revoked", expires_at: null }, now)).toBe(false);
  });

  it("label names stay unique", () => {
    const l = labelsForFieldNames(["step_1_title", "step_2_title", "role_based_access_13", "faq_1"]);
    expect(l.get("step_1_title")).toBe("Step 1 title");
    expect(l.get("role_based_access_13")).toBe("Role based access");
    expect(l.get("faq_1")).toBe("Faq 1"); // a single word on its own says too little
  });
});
