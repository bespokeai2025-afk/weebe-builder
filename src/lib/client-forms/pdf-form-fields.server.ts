/**
 * Read a fillable PDF's fields, and write answers back into a copy of it.
 *
 * The written copy stays fillable (not flattened), so the client or the team can still correct it
 * in any PDF reader, and it keeps the original design exactly.
 */
import {
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFHexString,
  PDFName,
  PDFOptionList,
  PDFRadioGroup,
  PDFString,
  PDFTextField,
  StandardFonts,
  type PDFField,
} from "pdf-lib";

import { labelsForFieldNames, type FormField, type FormFieldType, type FormValues } from "./client-forms.shared";

export interface ReadPdfFormResult {
  pageCount: number;
  fields: FormField[];
}

/** Rows within this many points read as one line when ordering fields top-to-bottom. */
const SAME_ROW_PT = 6;

function fieldType(f: PDFField): FormFieldType | null {
  if (f instanceof PDFTextField) return "text";
  if (f instanceof PDFCheckBox) return "checkbox";
  if (f instanceof PDFDropdown || f instanceof PDFOptionList) return "select";
  if (f instanceof PDFRadioGroup) return "radio";
  return null; // signatures and push buttons have nothing to fill in a web form
}

function tooltipOf(f: PDFField): string | null {
  const tu = f.acroField.dict.lookup(PDFName.of("TU"));
  if (tu instanceof PDFString || tu instanceof PDFHexString) {
    const s = tu.decodeText().trim();
    return s || null;
  }
  return null;
}

export async function readPdfFormFields(bytes: Uint8Array): Promise<ReadPdfFormResult> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const pages = doc.getPages();
  const pageOfRef = new Map<string, number>();
  pages.forEach((p, i) => pageOfRef.set(p.ref.toString(), i));
  // Widgets without a /P entry: find them in each page's annotation list instead.
  const pageOfWidget = new Map<string, number>();
  pages.forEach((p, i) => {
    const annots = p.node.Annots();
    if (!annots) return;
    for (let k = 0; k < annots.size(); k++) pageOfWidget.set(String(annots.get(k)), i);
  });

  const raw = doc.getForm().getFields();
  const labels = labelsForFieldNames(raw.map((f) => f.getName()));
  const placed: Array<FormField & { _y: number; _x: number }> = [];

  for (const f of raw) {
    const type = fieldType(f);
    if (!type) continue;
    const name = f.getName();
    const widget = f.acroField.getWidgets()[0];
    let page = 0;
    let x = 0;
    let y = 0;
    if (widget) {
      const pRef = widget.P();
      const widgetRef = doc.context.getObjectRef(widget.dict);
      page = (pRef && pageOfRef.get(pRef.toString())) ?? (widgetRef && pageOfWidget.get(widgetRef.toString())) ?? 0;
      const r = widget.getRectangle();
      x = r.x;
      y = r.y + r.height;
    }
    const field: FormField & { _y: number; _x: number } = {
      name,
      label: tooltipOf(f) ?? labels.get(name) ?? name,
      type,
      page,
      _x: x,
      _y: y,
    };
    if (f.isRequired()) field.required = true;
    if (f instanceof PDFTextField) {
      if (f.isMultiline()) field.multiline = true;
      const max = f.getMaxLength();
      if (max) field.maxLength = max;
      const text = f.getText();
      if (text) field.defaultValue = text;
    } else if (f instanceof PDFCheckBox) {
      if (f.isChecked()) field.defaultValue = true;
    } else if (f instanceof PDFDropdown || f instanceof PDFOptionList) {
      field.options = f.getOptions();
      const sel = f.getSelected()[0];
      if (sel) field.defaultValue = sel;
    } else if (f instanceof PDFRadioGroup) {
      field.options = f.getOptions();
      const sel = f.getSelected();
      if (sel) field.defaultValue = sel;
    }
    placed.push(field);
  }

  // Reading order: page, then top to bottom (PDF y grows upwards), then left to right.
  placed.sort((a, b) => {
    if (a.page !== b.page) return a.page - b.page;
    if (Math.abs(a._y - b._y) > SAME_ROW_PT) return b._y - a._y;
    return a._x - b._x;
  });

  return {
    pageCount: pages.length,
    fields: placed.map(({ _x, _y, ...f }) => f),
  };
}

/**
 * Characters the standard PDF font can draw (WinAnsi). Anything else would make the save throw;
 * the exact answer is still kept in the database, only the PDF copy shows a stand-in.
 */
function drawable(s: string): string {
  return s.replace(/[^\t\n\r\x20-\x7E -ÿ–—‘’‚“”„†‡•…‰€™]/g, "?");
}

/** A copy of the PDF with the answers written into its fields. */
export async function fillPdfForm(bytes: Uint8Array, values: FormValues): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const form = doc.getForm();
  for (const f of form.getFields()) {
    const v = values[f.getName()];
    if (v === undefined) continue;
    try {
      if (f instanceof PDFTextField) {
        const s = drawable(String(v));
        const max = f.getMaxLength();
        f.setText(max ? s.slice(0, max) : s);
      } else if (f instanceof PDFCheckBox) {
        if (v === true) f.check();
        else f.uncheck();
      } else if (f instanceof PDFDropdown || f instanceof PDFOptionList) {
        if (f.getOptions().includes(String(v))) f.select(String(v));
      } else if (f instanceof PDFRadioGroup) {
        if (f.getOptions().includes(String(v))) f.select(String(v));
      }
    } catch {
      // One awkward field (odd appearance stream, read-only flag) must not lose the whole copy.
    }
  }
  const font = await doc.embedFont(StandardFonts.Helvetica);
  form.updateFieldAppearances(font);
  return doc.save();
}

export function looksLikePdf(bytes: Uint8Array): boolean {
  return bytes.length > 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
}
