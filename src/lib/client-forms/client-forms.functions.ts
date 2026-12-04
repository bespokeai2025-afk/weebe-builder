/**
 * Client Forms — server functions.
 *
 * Signed-in functions are scoped to the caller's workspace. The public ones (bottom of the file)
 * take only a link token: the token is the whole of the client's access, so they return nothing
 * beyond that one form, and every file goes out as a short-lived signed URL.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { requireSupabaseAuth, requireWorkspaceId } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

import {
  applyFieldEdits,
  cleanFormValues,
  invalidFields,
  linkIsOpen,
  MAX_SUBMISSIONS_PER_LINK,
  missingRequiredFields,
  type FormField,
  type FormTemplateSettings,
  type FormValues,
} from "./client-forms.shared";
import { WEB_FORM_PRESETS } from "./web-form-presets.shared";
import { fillPdfForm, looksLikePdf, readPdfFormFields } from "./pdf-form-fields.server";

const BUCKET = "client-forms";
const MAX_PDF_BYTES = 26_214_400; // 25 MB
const SIGNED_URL_SECONDS = 60 * 30;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = () => supabaseAdmin as any;

let bucketReady = false;
async function ensureBucket() {
  if (bucketReady) return;
  const { data: buckets } = await supabaseAdmin.storage.listBuckets();
  if (!(buckets ?? []).some((b) => b.name === BUCKET)) {
    const { error } = await supabaseAdmin.storage.createBucket(BUCKET, {
      public: false,
      fileSizeLimit: MAX_PDF_BYTES,
    });
    if (error && !/already exists/i.test(error.message)) throw new Error(`Storage: ${error.message}`);
  }
  bucketReady = true;
}

function safeFileName(name: string): string {
  const base = name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-120) || "form.pdf";
  return /\.pdf$/i.test(base) ? base : `${base}.pdf`;
}

async function downloadPdf(path: string): Promise<Uint8Array> {
  const { data, error } = await supabaseAdmin.storage.from(BUCKET).download(path);
  if (error || !data) throw new Error("The PDF could not be read from storage.");
  return new Uint8Array(await data.arrayBuffer());
}

async function signedUrl(path: string | null | undefined, downloadAs?: string): Promise<string | null> {
  if (!path) return null;
  const { data } = await supabaseAdmin.storage
    .from(BUCKET)
    .createSignedUrl(path, SIGNED_URL_SECONDS, downloadAs ? { download: downloadAs } : undefined);
  return data?.signedUrl ?? null;
}

/**
 * The address clients open. Always the public site, never the origin the link was created from —
 * a link copied on a dev or preview server must still work for the client.
 */
function publicFormUrl(token: string): string {
  const base = (process.env.PUBLIC_BASE_URL || process.env.PUBLIC_APP_URL || process.env.VITE_PUBLIC_APP_URL || "https://webeesmartdash.com").replace(/\/+$/, "");
  return `${base}/form/${token}`;
}

function toFields(raw: unknown): FormField[] {
  return Array.isArray(raw) ? (raw as FormField[]) : [];
}

// ── Templates ────────────────────────────────────────────────────────────────

export const listClientFormTemplates = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const workspaceId = requireWorkspaceId(context.workspaceId);
    const { data, error } = await db()
      .from("client_form_templates")
      // "*": source / settings arrive with the web-forms migration; until then they are absent, not an error.
      .select("*")
      .eq("workspace_id", workspaceId)
      .is("archived_at", null)
      .order("created_at", { ascending: false });
    if (error) throw new Error(error.message);
    return { templates: (data ?? []) as Array<Record<string, any>> };
  });

/** Step 1 of adding a template: a signed URL the browser uploads the PDF to. */
export const createClientFormTemplateUploadUrl = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) => z.object({ fileName: z.string().min(1).max(300) }).parse(input))
  .handler(async ({ context, data }) => {
    const workspaceId = requireWorkspaceId(context.workspaceId);
    await ensureBucket();
    const storagePath = `${workspaceId}/templates/${crypto.randomUUID()}/${safeFileName(data.fileName)}`;
    const { data: signed, error } = await supabaseAdmin.storage.from(BUCKET).createSignedUploadUrl(storagePath);
    if (error || !signed) throw new Error("Could not prepare the upload.");
    return { signedUrl: signed.signedUrl, storagePath };
  });

/** Step 2: read the uploaded PDF's fields and save the template. */
export const registerClientFormTemplate = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) =>
    z
      .object({
        storagePath: z.string().min(1),
        fileName: z.string().min(1).max(300),
        name: z.string().trim().min(1).max(200),
        category: z.string().trim().min(1).max(40),
        description: z.string().trim().max(2000).optional(),
      })
      .parse(input),
  )
  .handler(async ({ context, data }) => {
    const workspaceId = requireWorkspaceId(context.workspaceId);
    if (!data.storagePath.startsWith(`${workspaceId}/templates/`)) throw new Error("Upload not found.");
    const bytes = await downloadPdf(data.storagePath);
    if (!looksLikePdf(bytes)) {
      await supabaseAdmin.storage.from(BUCKET).remove([data.storagePath]);
      throw new Error("That file is not a PDF.");
    }
    let parsed;
    try {
      parsed = await readPdfFormFields(bytes);
    } catch {
      await supabaseAdmin.storage.from(BUCKET).remove([data.storagePath]);
      throw new Error("That PDF could not be opened. If it is password-protected, remove the password and try again.");
    }
    const { data: row, error } = await db()
      .from("client_form_templates")
      .insert({
        workspace_id: workspaceId,
        name: data.name,
        category: data.category,
        description: data.description || null,
        pdf_path: data.storagePath,
        file_name: data.fileName,
        page_count: parsed.pageCount,
        fields: parsed.fields,
        created_by: context.userId,
      })
      .select("id, name, fields, page_count")
      .single();
    if (error) throw new Error(error.message);
    return { template: row as Record<string, any> };
  });

/** The ready-made web forms a workspace can start from. */
export const listWebFormPresets = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async () => ({
    presets: WEB_FORM_PRESETS.map((p) => ({
      id: p.id,
      name: p.name,
      category: p.category,
      description: p.description,
      fieldCount: p.fields().length,
    })),
  }));

/** A web form from a preset: no PDF, fields defined here, owned by the workspace from now on. */
export const createWebFormTemplate = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) =>
    z.object({ presetId: z.string().min(1), name: z.string().trim().min(1).max(200).optional() }).parse(input),
  )
  .handler(async ({ context, data }) => {
    const workspaceId = requireWorkspaceId(context.workspaceId);
    const preset = WEB_FORM_PRESETS.find((p) => p.id === data.presetId);
    if (!preset) throw new Error("Unknown form.");
    const fields = preset.fields();
    const { data: row, error } = await db()
      .from("client_form_templates")
      .insert({
        workspace_id: workspaceId,
        name: data.name || preset.name,
        category: preset.category,
        description: preset.description,
        source: "web",
        settings: preset.settings,
        pdf_path: null,
        file_name: null,
        page_count: new Set(fields.map((f) => f.page)).size,
        fields,
        created_by: context.userId,
      })
      .select("id, name")
      .single();
    if (error) {
      if (/source|settings|pdf_path|schema cache|column/i.test(error.message)) {
        throw new Error(
          "Web forms need a database update first: run supabase/migrations/20261204000000_client_form_web_forms.sql in the Supabase SQL editor.",
        );
      }
      throw new Error(error.message);
    }
    return { template: row as { id: string; name: string } };
  });

export const updateClientFormTemplate = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) =>
    z
      .object({
        id: z.string().uuid(),
        name: z.string().trim().min(1).max(200).optional(),
        category: z.string().trim().min(1).max(40).optional(),
        description: z.string().trim().max(2000).nullable().optional(),
        fieldEdits: z
          .array(
            z.object({
              name: z.string(),
              label: z.string().max(200).optional(),
              required: z.boolean().optional(),
              hidden: z.boolean().optional(),
            }),
          )
          .max(2000)
          .optional(),
        settings: z
          .object({
            addToPipeline: z.boolean().optional(),
            pipelineStage: z.string().trim().max(40).optional(),
          })
          .optional(),
      })
      .parse(input),
  )
  .handler(async ({ context, data }) => {
    const workspaceId = requireWorkspaceId(context.workspaceId);
    const { data: current, error: readErr } = await db()
      .from("client_form_templates")
      .select("*")
      .eq("id", data.id)
      .eq("workspace_id", workspaceId)
      .single();
    if (readErr || !current) throw new Error("Template not found.");
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (data.name !== undefined) patch.name = data.name;
    if (data.category !== undefined) patch.category = data.category;
    if (data.description !== undefined) patch.description = data.description || null;
    if (data.fieldEdits?.length) patch.fields = applyFieldEdits(toFields(current.fields), data.fieldEdits);
    if (data.settings) {
      const { isPipelineStage } = await import("@/lib/pipeline/pipeline-stages.shared");
      if (data.settings.pipelineStage && !isPipelineStage(data.settings.pipelineStage)) throw new Error("Unknown pipeline stage.");
      patch.settings = { ...((current.settings as FormTemplateSettings | undefined) ?? {}), ...data.settings };
    }
    const { error } = await db()
      .from("client_form_templates")
      .update(patch)
      .eq("id", data.id)
      .eq("workspace_id", workspaceId);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

/** Archived templates disappear from the list; their links and responses are kept. */
export const archiveClientFormTemplate = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) => z.object({ id: z.string().uuid() }).parse(input))
  .handler(async ({ context, data }) => {
    const workspaceId = requireWorkspaceId(context.workspaceId);
    const { error } = await db()
      .from("client_form_templates")
      .update({ archived_at: new Date().toISOString() })
      .eq("id", data.id)
      .eq("workspace_id", workspaceId);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

export const getClientFormTemplatePdfUrl = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) => z.object({ id: z.string().uuid() }).parse(input))
  .handler(async ({ context, data }) => {
    const workspaceId = requireWorkspaceId(context.workspaceId);
    const { data: t } = await db()
      .from("client_form_templates")
      .select("pdf_path")
      .eq("id", data.id)
      .eq("workspace_id", workspaceId)
      .single();
    if (!t) throw new Error("Template not found.");
    if (!t.pdf_path) throw new Error("This is a web form — it has no PDF.");
    return { url: await signedUrl(t.pdf_path) };
  });

// ── Links ────────────────────────────────────────────────────────────────────

export const createClientFormLink = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) =>
    z
      .object({
        templateId: z.string().uuid(),
        recipientName: z.string().trim().min(1).max(200),
        recipientEmail: z.string().trim().email().max(320).optional().or(z.literal("")),
        recipientCompany: z.string().trim().max(200).optional(),
        message: z.string().trim().max(2000).optional(),
        expiresInDays: z.number().int().min(1).max(365).nullable().optional(),
        prefill: z.record(z.union([z.string(), z.boolean()])).optional(),
      })
      .parse(input),
  )
  .handler(async ({ context, data }) => {
    const workspaceId = requireWorkspaceId(context.workspaceId);
    const { data: t } = await db()
      .from("client_form_templates")
      .select("id, fields")
      .eq("id", data.templateId)
      .eq("workspace_id", workspaceId)
      .is("archived_at", null)
      .single();
    if (!t) throw new Error("Template not found.");
    const expiresAt = data.expiresInDays ? new Date(Date.now() + data.expiresInDays * 86_400_000).toISOString() : null;
    const { data: link, error } = await db()
      .from("client_form_links")
      .insert({
        workspace_id: workspaceId,
        template_id: t.id,
        recipient_name: data.recipientName,
        recipient_email: data.recipientEmail || null,
        recipient_company: data.recipientCompany || null,
        message: data.message || null,
        prefill: data.prefill ? cleanFormValues(toFields(t.fields), data.prefill) : {},
        expires_at: expiresAt,
        created_by: context.userId,
      })
      .select("id, token")
      .single();
    if (error) throw new Error(error.message);
    return { id: link.id as string, token: link.token as string, url: publicFormUrl(link.token) };
  });

export const listClientFormLinks = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const workspaceId = requireWorkspaceId(context.workspaceId);
    const { data, error } = await db()
      .from("client_form_links")
      .select(
        "id, token, template_id, recipient_name, recipient_email, recipient_company, status, expires_at, opened_at, submitted_at, created_at, client_form_templates(name, category)",
      )
      .eq("workspace_id", workspaceId)
      .order("created_at", { ascending: false })
      .limit(500);
    if (error) throw new Error(error.message);
    return {
      links: ((data ?? []) as Array<Record<string, any>>).map((l) => ({ ...l, url: publicFormUrl(l.token) })),
    };
  });

export const revokeClientFormLink = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) => z.object({ id: z.string().uuid() }).parse(input))
  .handler(async ({ context, data }) => {
    const workspaceId = requireWorkspaceId(context.workspaceId);
    const { error } = await db()
      .from("client_form_links")
      .update({ status: "revoked" })
      .eq("id", data.id)
      .eq("workspace_id", workspaceId);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

/** Every response on one link, newest first, with the template's fields to label the answers. */
export const getClientFormResponses = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) => z.object({ linkId: z.string().uuid() }).parse(input))
  .handler(async ({ context, data }) => {
    const workspaceId = requireWorkspaceId(context.workspaceId);
    const { data: link } = await db()
      .from("client_form_links")
      .select("id, recipient_name, template_id, client_form_templates(name, fields)")
      .eq("id", data.linkId)
      .eq("workspace_id", workspaceId)
      .single();
    if (!link) throw new Error("Link not found.");
    const { data: subs, error } = await db()
      .from("client_form_submissions")
      .select("*")
      .eq("link_id", data.linkId)
      .eq("workspace_id", workspaceId)
      .order("created_at", { ascending: false });
    if (error) throw new Error(error.message);
    const templateName = link.client_form_templates?.name ?? "Form";
    const responses = await Promise.all(
      (subs ?? []).map(async (s: Record<string, any>) => ({
        id: s.id as string,
        kind: s.kind as "online" | "upload",
        values: (s.values ?? {}) as FormValues,
        fileName: s.file_name as string | null,
        submittedByName: s.submitted_by_name as string | null,
        createdAt: s.created_at as string,
        leadId: (s.lead_id as string | null | undefined) ?? null,
        pdfUrl: await signedUrl(
          s.pdf_path,
          s.file_name || `${templateName} - ${link.recipient_name}.pdf`.replace(/[\\/:*?"<>|]/g, "_"),
        ),
      })),
    );
    return { fields: toFields(link.client_form_templates?.fields), templateName, responses };
  });

// ── Public (token only) ──────────────────────────────────────────────────────

const tokenSchema = z.object({ token: z.string().uuid() });

async function linkByToken(token: string) {
  const { data } = await db()
    .from("client_form_links")
    .select(
      "id, workspace_id, template_id, recipient_name, recipient_email, recipient_company, message, prefill, status, expires_at, opened_at, client_form_templates(*)",
    )
    .eq("token", token)
    .maybeSingle();
  return data as (Record<string, any> & { status: string; expires_at: string | null }) | null;
}

async function businessNameOf(workspaceId: string): Promise<string | null> {
  const { data: ws } = await db()
    .from("workspace_settings")
    .select("business_name")
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (ws?.business_name) return ws.business_name as string;
  const { data: w } = await db().from("workspaces").select("name").eq("id", workspaceId).maybeSingle();
  return (w?.name as string) ?? null;
}

export const getPublicClientForm = createServerFn({ method: "POST" })
  .validator((input) => tokenSchema.parse(input))
  .handler(async ({ data }) => {
    const link = await linkByToken(data.token);
    const t = link?.client_form_templates;
    if (!link || !t || t.archived_at) return { state: "not_found" as const };
    if (!linkIsOpen(link)) return { state: "closed" as const, businessName: await businessNameOf(link.workspace_id) };

    if (!link.opened_at) {
      await db()
        .from("client_form_links")
        .update({ opened_at: new Date().toISOString(), ...(link.status === "sent" ? { status: "opened" } : {}) })
        .eq("id", link.id);
    }
    const fields = toFields(t.fields).filter((f) => !f.hidden);
    const initial: FormValues = {};
    for (const f of fields) if (f.defaultValue !== undefined) initial[f.name] = f.defaultValue;
    Object.assign(initial, cleanFormValues(fields, link.prefill ?? {}));

    return {
      state: "open" as const,
      submitted: link.status === "submitted",
      formName: t.name as string,
      description: (t.description as string | null) ?? null,
      message: (link.message as string | null) ?? null,
      recipientName: link.recipient_name as string,
      businessName: await businessNameOf(link.workspace_id),
      fields,
      initialValues: initial,
      source: (t.source === "web" ? "web" : "pdf") as "web" | "pdf",
      blankPdfUrl: t.pdf_path ? await signedUrl(t.pdf_path, t.file_name || `${t.name}.pdf`) : null,
    };
  });

async function recordSubmission(
  link: Record<string, any>,
  row: { kind: "online" | "upload"; values: FormValues; pdfPath: string | null; fileName: string | null; name?: string },
): Promise<string> {
  const { count } = await db()
    .from("client_form_submissions")
    .select("id", { count: "exact", head: true })
    .eq("link_id", link.id);
  if ((count ?? 0) >= MAX_SUBMISSIONS_PER_LINK) {
    throw new Error("This link has reached its limit of responses. Please ask for a new link.");
  }
  const { data: saved, error } = await db()
    .from("client_form_submissions")
    .insert({
      workspace_id: link.workspace_id,
      link_id: link.id,
      template_id: link.template_id,
      kind: row.kind,
      values: row.values,
      pdf_path: row.pdfPath,
      file_name: row.fileName,
      submitted_by_name: row.name || null,
    })
    .select("id")
    .single();
  if (error || !saved) throw new Error("Your response could not be saved. Please try again.");
  await db()
    .from("client_form_links")
    .update({ status: "submitted", submitted_at: new Date().toISOString() })
    .eq("id", link.id);
  return saved.id as string;
}

export const submitPublicClientForm = createServerFn({ method: "POST" })
  .validator((input) =>
    tokenSchema
      .extend({
        values: z.record(z.union([z.string(), z.boolean()])),
        submittedByName: z.string().trim().max(200).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data }) => {
    const link = await linkByToken(data.token);
    const t = link?.client_form_templates;
    if (!link || !t || t.archived_at || !linkIsOpen(link)) throw new Error("This link is no longer active.");
    const fields = toFields(t.fields);
    const values = cleanFormValues(fields, data.values);
    const missing = missingRequiredFields(fields, values);
    if (missing.length) throw new Error(`Please complete: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? "…" : ""}`);
    const invalid = invalidFields(fields, values);
    if (invalid.length) throw new Error(`Please check: ${invalid.slice(0, 5).join(", ")}`);

    if (t.source === "web" || !t.pdf_path) {
      const submissionId = await recordSubmission(link, { kind: "online", values, pdfPath: null, fileName: null, name: data.submittedByName });
      const settings = (t.settings ?? {}) as FormTemplateSettings;
      if (settings.addToPipeline) {
        try {
          const { addSubmissionToPipeline } = await import("./client-form-leads.server");
          const leadId = await addSubmissionToPipeline({
            workspaceId: link.workspace_id,
            formName: t.name,
            fields,
            values,
            stage: settings.pipelineStage,
            recipient: { name: link.recipient_name, email: link.recipient_email, company: link.recipient_company },
          });
          if (leadId) await db().from("client_form_submissions").update({ lead_id: leadId }).eq("id", submissionId);
        } catch (err) {
          // The client's answers are saved either way; the pipeline is a convenience on top.
          console.error("[client-forms] adding submission to pipeline failed:", (err as Error).message);
        }
      }
      return { ok: true, filledPdfUrl: null };
    }

    await ensureBucket();
    const filled = await fillPdfForm(await downloadPdf(t.pdf_path), values);
    const fileName = `${t.name} - ${link.recipient_name}.pdf`.replace(/[\\/:*?"<>|]/g, "_");
    const pdfPath = `${link.workspace_id}/responses/${link.id}/${Date.now()}_${safeFileName(fileName)}`;
    const { error: upErr } = await supabaseAdmin.storage
      .from(BUCKET)
      .upload(pdfPath, filled, { contentType: "application/pdf", upsert: false });
    if (upErr) throw new Error("Your response could not be saved. Please try again.");

    await recordSubmission(link, { kind: "online", values, pdfPath, fileName, name: data.submittedByName });
    return { ok: true, filledPdfUrl: await signedUrl(pdfPath, fileName) };
  });

/** For a client who filled the PDF offline: a signed URL to upload their completed copy. */
export const createPublicClientFormUploadUrl = createServerFn({ method: "POST" })
  .validator((input) => tokenSchema.extend({ fileName: z.string().min(1).max(300) }).parse(input))
  .handler(async ({ data }) => {
    const link = await linkByToken(data.token);
    if (!link || !link.client_form_templates || !linkIsOpen(link)) throw new Error("This link is no longer active.");
    if (link.client_form_templates.source === "web") throw new Error("This form is filled in online.");
    await ensureBucket();
    const storagePath = `${link.workspace_id}/uploads/${link.id}/${Date.now()}_${safeFileName(data.fileName)}`;
    const { data: signed, error } = await supabaseAdmin.storage.from(BUCKET).createSignedUploadUrl(storagePath);
    if (error || !signed) throw new Error("Could not prepare the upload.");
    return { signedUrl: signed.signedUrl, storagePath };
  });

export const recordPublicClientFormUpload = createServerFn({ method: "POST" })
  .validator((input) =>
    tokenSchema
      .extend({
        storagePath: z.string().min(1),
        fileName: z.string().min(1).max(300),
        submittedByName: z.string().trim().max(200).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data }) => {
    const link = await linkByToken(data.token);
    if (!link || !link.client_form_templates || !linkIsOpen(link)) throw new Error("This link is no longer active.");
    if (!data.storagePath.startsWith(`${link.workspace_id}/uploads/${link.id}/`)) throw new Error("Upload not found.");
    const bytes = await downloadPdf(data.storagePath);
    if (!looksLikePdf(bytes)) {
      await supabaseAdmin.storage.from(BUCKET).remove([data.storagePath]);
      throw new Error("Please upload the completed form as a PDF.");
    }
    // A completed fillable PDF carries its answers — keep them so they show next to online responses.
    let values: FormValues = {};
    try {
      const fields = toFields(link.client_form_templates.fields);
      const { fields: read } = await readPdfFormFields(bytes);
      const raw: Record<string, unknown> = {};
      for (const f of read) if (f.defaultValue !== undefined) raw[f.name] = f.defaultValue;
      values = cleanFormValues(fields, raw);
    } catch {
      // Scanned or flattened copies have no fields; the file itself is the response.
    }
    await recordSubmission(link, {
      kind: "upload",
      values,
      pdfPath: data.storagePath,
      fileName: data.fileName,
      name: data.submittedByName,
    });
    return { ok: true };
  });
