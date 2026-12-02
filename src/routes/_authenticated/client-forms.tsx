import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Archive, Check, Copy, Download, ExternalLink, Eye, FileSignature, FileText, Inbox, Link2,
  Loader2, Mail, Pencil, Plus, Send, UploadCloud, XCircle,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  archiveClientFormTemplate, createClientFormLink, createClientFormTemplateUploadUrl,
  getClientFormResponses, getClientFormTemplatePdfUrl, listClientFormLinks, listClientFormTemplates,
  registerClientFormTemplate, revokeClientFormLink, updateClientFormTemplate,
} from "@/lib/client-forms/client-forms.functions";
import { FORM_CATEGORIES, linkIsOpen, type FormField } from "@/lib/client-forms/client-forms.shared";

export const Route = createFileRoute("/_authenticated/client-forms")({
  head: () => ({ meta: [{ title: "Client Forms — WEBEE" }] }),
  component: ClientFormsPage,
});

type Template = {
  id: string; name: string; category: string; description: string | null; file_name: string | null;
  page_count: number; fields: FormField[]; created_at: string;
};
type LinkRow = {
  id: string; token: string; template_id: string; recipient_name: string; recipient_email: string | null;
  recipient_company: string | null; status: string; expires_at: string | null; opened_at: string | null;
  submitted_at: string | null; created_at: string; url: string; client_form_templates: { name: string; category: string } | null;
};

const EXPIRY_OPTIONS = [
  { days: 7, label: "7 days" },
  { days: 14, label: "14 days" },
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
  { days: null, label: "Never" },
] as const;

const inputCls =
  "w-full rounded-lg border border-border dark:border-white/[0.1] bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-primary/40";
const btnPrimary =
  "inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50 transition-colors";
const btnGhost =
  "inline-flex items-center gap-1.5 rounded-lg border border-border dark:border-white/[0.1] px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted/60 disabled:opacity-50 transition-colors";

/**
 * Copy text, falling back to a hidden textarea where the Clipboard API is unavailable
 * (plain-http dev hosts, some embedded browsers) or refuses.
 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the textarea route
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function categoryLabel(id: string) {
  return FORM_CATEGORIES.find((c) => c.id === id)?.label ?? id;
}

function fmtDate(iso: string | null) {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function linkState(l: LinkRow): { label: string; cls: string } {
  if (l.status === "revoked") return { label: "Revoked", cls: "bg-muted text-muted-foreground" };
  if (!linkIsOpen(l)) return { label: "Expired", cls: "bg-muted text-muted-foreground" };
  if (l.status === "submitted") return { label: "Submitted", cls: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" };
  if (l.status === "opened") return { label: "Opened", cls: "bg-amber-500/15 text-amber-600 dark:text-amber-400" };
  return { label: "Sent", cls: "bg-blue-500/15 text-blue-600 dark:text-blue-400" };
}

function CopyLinkButton({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className={btnGhost}
      title={url}
      onClick={async () => {
        if (await copyText(url)) {
          setCopied(true);
          toast.success("Link copied");
          setTimeout(() => setCopied(false), 1800);
        } else {
          window.prompt("Copy this link:", url);
        }
      }}
    >
      {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
      {copied ? "Copied" : "Copy link"}
    </button>
  );
}

function ClientFormsPage() {
  const qc = useQueryClient();
  const listTemplatesFn = useServerFn(listClientFormTemplates);
  const listLinksFn = useServerFn(listClientFormLinks);
  const revokeFn = useServerFn(revokeClientFormLink);
  const archiveFn = useServerFn(archiveClientFormTemplate);
  const pdfUrlFn = useServerFn(getClientFormTemplatePdfUrl);

  const [tab, setTab] = useState("links");
  const [uploadOpen, setUploadOpen] = useState(false);
  const [linkFor, setLinkFor] = useState<string | null | undefined>(undefined); // undefined = closed
  const [editing, setEditing] = useState<Template | null>(null);
  const [responsesFor, setResponsesFor] = useState<LinkRow | null>(null);

  const templatesQ = useQuery({ queryKey: ["client-form-templates"], queryFn: () => listTemplatesFn(), throwOnError: false });
  const linksQ = useQuery({ queryKey: ["client-form-links"], queryFn: () => listLinksFn(), throwOnError: false });
  const templates = (templatesQ.data?.templates ?? []) as Template[];
  const links = (linksQ.data?.links ?? []) as LinkRow[];
  const setupError = templatesQ.error ?? linksQ.error;

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["client-form-templates"] });
    qc.invalidateQueries({ queryKey: ["client-form-links"] });
  };

  const counts = useMemo(() => {
    const open = links.filter((l) => linkIsOpen(l));
    return {
      awaiting: open.filter((l) => l.status === "sent" || l.status === "opened").length,
      submitted: links.filter((l) => l.status === "submitted").length,
    };
  }, [links]);

  async function previewPdf(id: string) {
    const w = window.open("", "_blank");
    try {
      const { url } = await pdfUrlFn({ data: { id } });
      if (url && w) w.location.href = url;
      else w?.close();
    } catch (e) {
      w?.close();
      toast.error((e as Error).message);
    }
  }

  return (
    <div className="min-h-screen bg-transparent">
      <div className="sticky top-0 z-20 flex items-center gap-3 border-b border-border bg-[hsl(var(--background))]/95 px-5 py-3 backdrop-blur-sm dark:border-white/[0.07]">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/15 ring-1 ring-primary/25">
          <FileSignature className="h-4 w-4 text-primary" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold">Client Forms</p>
          <p className="truncate text-[11px] text-muted-foreground">
            Send onboarding packs, agreements and other PDF forms as private links, and collect them back.
          </p>
        </div>
        <button className={btnGhost} onClick={() => setUploadOpen(true)}>
          <UploadCloud className="h-3.5 w-3.5" /> Upload form
        </button>
        <button className={btnPrimary} onClick={() => setLinkFor(null)} disabled={!templates.length}>
          <Plus className="h-3.5 w-3.5" /> New link
        </button>
      </div>

      <div className="space-y-5 px-5 py-6">
        {setupError ? (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/[0.06] p-4 text-sm">
            <p className="font-medium">Client Forms isn't set up on this database yet.</p>
            <p className="mt-1 text-muted-foreground">
              Apply the migration <code className="text-xs">supabase/migrations/20261202000000_client_forms.sql</code>, then
              reload this page.
            </p>
          </div>
        ) : null}

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[
            { label: "Forms", value: templates.length },
            { label: "Links sent", value: links.length },
            { label: "Awaiting reply", value: counts.awaiting },
            { label: "Submitted", value: counts.submitted },
          ].map((s) => (
            <div key={s.label} className="rounded-xl border border-border bg-[hsl(var(--card))] px-4 py-3 dark:border-white/[0.07]">
              <p className="text-[10px] uppercase tracking-wide text-muted-foreground">{s.label}</p>
              <p className="text-xl font-bold tabular-nums">{s.value}</p>
            </div>
          ))}
        </div>

        <Tabs value={tab} onValueChange={setTab}>
          <TabsList>
            <TabsTrigger value="links">Links</TabsTrigger>
            <TabsTrigger value="templates">Forms</TabsTrigger>
          </TabsList>

          <TabsContent value="links" className="mt-4">
            {linksQ.isLoading ? (
              <div className="flex justify-center py-16"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
            ) : links.length === 0 ? (
              <EmptyState
                icon={Link2}
                title="No links yet"
                body={templates.length ? "Create a link for a client to send them a form." : "Upload a fillable PDF first, then create a link for each client."}
                action={templates.length ? <button className={btnPrimary} onClick={() => setLinkFor(null)}><Plus className="h-3.5 w-3.5" /> New link</button>
                  : <button className={btnPrimary} onClick={() => setUploadOpen(true)}><UploadCloud className="h-3.5 w-3.5" /> Upload form</button>}
              />
            ) : (
              <div className="overflow-x-auto rounded-xl border border-border dark:border-white/[0.07]">
                <table className="w-full text-sm">
                  <thead className="bg-muted/40 text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                    <tr>
                      <th className="px-4 py-2.5 font-medium">Recipient</th>
                      <th className="px-4 py-2.5 font-medium">Form</th>
                      <th className="px-4 py-2.5 font-medium">Status</th>
                      <th className="px-4 py-2.5 font-medium">Sent</th>
                      <th className="px-4 py-2.5 font-medium">Expires</th>
                      <th className="px-4 py-2.5" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border dark:divide-white/[0.06]">
                    {links.map((l) => {
                      const st = linkState(l);
                      const usable = linkIsOpen(l);
                      return (
                        <tr key={l.id} className="align-middle">
                          <td className="px-4 py-3">
                            <p className="font-medium">{l.recipient_name}</p>
                            <p className="text-xs text-muted-foreground">{[l.recipient_company, l.recipient_email].filter(Boolean).join(" · ") || "—"}</p>
                          </td>
                          <td className="px-4 py-3">{l.client_form_templates?.name ?? "—"}</td>
                          <td className="px-4 py-3">
                            <span className={cn("rounded-full px-2 py-0.5 text-[11px] font-semibold", st.cls)}>{st.label}</span>
                          </td>
                          <td className="px-4 py-3 tabular-nums text-muted-foreground">{fmtDate(l.created_at)}</td>
                          <td className="px-4 py-3 tabular-nums text-muted-foreground">{l.expires_at ? fmtDate(l.expires_at) : "Never"}</td>
                          <td className="px-4 py-3">
                            <div className="flex flex-wrap justify-end gap-1.5">
                              {l.status === "submitted" ? (
                                <button className={btnPrimary} onClick={() => setResponsesFor(l)}>
                                  <Inbox className="h-3.5 w-3.5" /> Responses
                                </button>
                              ) : null}
                              {usable ? <CopyLinkButton url={l.url} /> : null}
                              {usable && l.recipient_email ? (
                                <a
                                  className={btnGhost}
                                  href={`mailto:${encodeURIComponent(l.recipient_email)}?subject=${encodeURIComponent(l.client_form_templates?.name ?? "Form")}&body=${encodeURIComponent(`Hi ${l.recipient_name},\n\nPlease complete this form:\n${l.url}\n\nThank you.`)}`}
                                >
                                  <Mail className="h-3.5 w-3.5" /> Email
                                </a>
                              ) : null}
                              {usable ? (
                                <a className={btnGhost} href={l.url} target="_blank" rel="noreferrer" title="Open as the client sees it">
                                  <ExternalLink className="h-3.5 w-3.5" />
                                </a>
                              ) : null}
                              {l.status !== "revoked" ? (
                                <button
                                  className={btnGhost}
                                  title="Revoke link"
                                  onClick={async () => {
                                    if (!confirm(`Revoke the link for ${l.recipient_name}? It will stop working straight away.`)) return;
                                    try { await revokeFn({ data: { id: l.id } }); refresh(); toast.success("Link revoked"); }
                                    catch (e) { toast.error((e as Error).message); }
                                  }}
                                >
                                  <XCircle className="h-3.5 w-3.5" />
                                </button>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </TabsContent>

          <TabsContent value="templates" className="mt-4">
            {templatesQ.isLoading ? (
              <div className="flex justify-center py-16"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
            ) : templates.length === 0 ? (
              <EmptyState
                icon={FileText}
                title="No forms yet"
                body="Upload a fillable PDF — an onboarding pack, agreement or script form. Its fields are read automatically."
                action={<button className={btnPrimary} onClick={() => setUploadOpen(true)}><UploadCloud className="h-3.5 w-3.5" /> Upload form</button>}
              />
            ) : (
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {templates.map((t) => {
                  const visible = t.fields.filter((f) => !f.hidden).length;
                  return (
                    <div key={t.id} className="flex flex-col rounded-xl border border-border bg-[hsl(var(--card))] p-4 dark:border-white/[0.07]">
                      <div className="flex items-start justify-between gap-2">
                        <p className="font-semibold leading-snug">{t.name}</p>
                        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">{categoryLabel(t.category)}</span>
                      </div>
                      {t.description ? <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{t.description}</p> : null}
                      <p className="mt-2 text-xs tabular-nums text-muted-foreground">
                        {t.page_count} page{t.page_count === 1 ? "" : "s"} · {visible} field{visible === 1 ? "" : "s"}
                      </p>
                      {t.fields.length === 0 ? (
                        <p className="mt-2 rounded-md bg-amber-500/10 px-2 py-1 text-[11px] text-amber-700 dark:text-amber-400">
                          No fillable fields found — clients can download it and upload a completed copy.
                        </p>
                      ) : null}
                      <div className="mt-auto flex flex-wrap gap-1.5 pt-3">
                        <button className={btnPrimary} onClick={() => setLinkFor(t.id)}><Send className="h-3.5 w-3.5" /> Create link</button>
                        <button className={btnGhost} onClick={() => previewPdf(t.id)}><Eye className="h-3.5 w-3.5" /> PDF</button>
                        {t.fields.length ? (
                          <button className={btnGhost} onClick={() => setEditing(t)}><Pencil className="h-3.5 w-3.5" /> Fields</button>
                        ) : null}
                        <button
                          className={btnGhost}
                          title="Archive"
                          onClick={async () => {
                            if (!confirm(`Archive "${t.name}"? Existing links and responses are kept.`)) return;
                            try { await archiveFn({ data: { id: t.id } }); refresh(); }
                            catch (e) { toast.error((e as Error).message); }
                          }}
                        >
                          <Archive className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </TabsContent>
        </Tabs>
      </div>

      <UploadTemplateDialog open={uploadOpen} onOpenChange={setUploadOpen} onDone={(fields) => { refresh(); setTab("templates"); toast.success(`Form added — ${fields} field${fields === 1 ? "" : "s"} found`); }} />
      <CreateLinkDialog
        open={linkFor !== undefined}
        initialTemplateId={linkFor ?? null}
        templates={templates}
        onOpenChange={(o) => { if (!o) setLinkFor(undefined); }}
        onDone={() => { refresh(); setTab("links"); }}
      />
      {editing ? <EditFieldsDialog template={editing} onClose={() => setEditing(null)} onSaved={refresh} /> : null}
      {responsesFor ? <ResponsesDialog link={responsesFor} onClose={() => setResponsesFor(null)} /> : null}
    </div>
  );
}

function EmptyState({ icon: Icon, title, body, action }: { icon: React.ElementType; title: string; body: string; action: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center rounded-xl border border-dashed border-border px-6 py-14 text-center dark:border-white/[0.1]">
      <Icon className="h-6 w-6 text-muted-foreground" />
      <p className="mt-3 font-medium">{title}</p>
      <p className="mt-1 max-w-sm text-sm text-muted-foreground">{body}</p>
      <div className="mt-4">{action}</div>
    </div>
  );
}

function UploadTemplateDialog({ open, onOpenChange, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; onDone: (fieldCount: number) => void }) {
  const uploadUrlFn = useServerFn(createClientFormTemplateUploadUrl);
  const registerFn = useServerFn(registerClientFormTemplate);
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState("");
  const [category, setCategory] = useState<string>("onboarding");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  function reset() { setFile(null); setName(""); setCategory("onboarding"); setDescription(""); }

  function pick(f: File | undefined) {
    if (!f) return;
    if (!/\.pdf$/i.test(f.name) && f.type !== "application/pdf") { toast.error("Choose a PDF file."); return; }
    if (f.size > 26_214_400) { toast.error("That PDF is over 25 MB."); return; }
    setFile(f);
    if (!name) setName(f.name.replace(/\.pdf$/i, "").replace(/[_-]+/g, " ").replace(/\s+v\d+.*$/i, "").replace(/\(\d+\)/g, "").trim());
  }

  async function submit() {
    if (!file || !name.trim()) return;
    setBusy(true);
    try {
      const { signedUrl, storagePath } = await uploadUrlFn({ data: { fileName: file.name } });
      const put = await fetch(signedUrl, { method: "PUT", body: file, headers: { "Content-Type": "application/pdf" } });
      if (!put.ok) throw new Error("The upload failed. Please try again.");
      const { template } = await registerFn({ data: { storagePath, fileName: file.name, name: name.trim(), category, description: description.trim() || undefined } });
      onDone((template.fields as FormField[]).length);
      reset();
      onOpenChange(false);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!busy) { onOpenChange(o); if (!o) reset(); } }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Upload a form</DialogTitle>
          <DialogDescription>A fillable PDF works best: its fields become an online form, and answers are written back into your PDF.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => { e.preventDefault(); pick(e.dataTransfer.files[0]); }}
            className="flex w-full flex-col items-center rounded-xl border-2 border-dashed border-border px-4 py-6 text-center hover:bg-muted/40 dark:border-white/[0.12]"
          >
            <UploadCloud className="h-6 w-6 text-muted-foreground" />
            <span className="mt-2 text-sm font-medium">{file ? file.name : "Drop a PDF here or click to choose"}</span>
            {file ? <span className="text-xs text-muted-foreground">{(file.size / 1_048_576).toFixed(1)} MB</span> : null}
          </button>
          <input ref={inputRef} type="file" accept="application/pdf,.pdf" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
          <label className="block space-y-1">
            <span className="text-xs font-medium">Name</span>
            <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="WEBEE Lite Client Onboarding" />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium">Type</span>
            <select className={inputCls} value={category} onChange={(e) => setCategory(e.target.value)}>
              {FORM_CATEGORIES.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium">Note for the client <span className="font-normal text-muted-foreground">(optional, shown at the top of the form)</span></span>
            <textarea className={cn(inputCls, "min-h-[70px]")} value={description} onChange={(e) => setDescription(e.target.value)} />
          </label>
        </div>
        <div className="flex justify-end gap-2 pt-2">
          <button className={btnGhost} onClick={() => onOpenChange(false)} disabled={busy}>Cancel</button>
          <button className={btnPrimary} onClick={submit} disabled={!file || !name.trim() || busy}>
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <UploadCloud className="h-3.5 w-3.5" />}
            {busy ? "Reading fields…" : "Upload"}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function CreateLinkDialog({
  open, onOpenChange, templates, initialTemplateId, onDone,
}: {
  open: boolean; onOpenChange: (o: boolean) => void; templates: Template[]; initialTemplateId: string | null; onDone: () => void;
}) {
  const createFn = useServerFn(createClientFormLink);
  const [templateId, setTemplateId] = useState<string>("");
  const [recipientName, setRecipientName] = useState("");
  const [recipientEmail, setRecipientEmail] = useState("");
  const [recipientCompany, setRecipientCompany] = useState("");
  const [message, setMessage] = useState("");
  const [expiry, setExpiry] = useState<string>("30");
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<string | null>(null); // the new link's public URL
  const [lastOpenKey, setLastOpenKey] = useState<string | null>(null);

  // Reset when the dialog opens (for a given template).
  const openKey = open ? `open:${initialTemplateId ?? ""}` : null;
  if (openKey !== lastOpenKey) {
    setLastOpenKey(openKey);
    if (open) {
      setTemplateId(initialTemplateId ?? templates[0]?.id ?? "");
      setRecipientName(""); setRecipientEmail(""); setRecipientCompany(""); setMessage(""); setExpiry("30"); setCreated(null);
    }
  }

  async function submit() {
    if (!templateId || !recipientName.trim()) return;
    setBusy(true);
    try {
      const { url } = await createFn({
        data: {
          templateId,
          recipientName: recipientName.trim(),
          recipientEmail: recipientEmail.trim(),
          recipientCompany: recipientCompany.trim() || undefined,
          message: message.trim() || undefined,
          expiresInDays: expiry === "never" ? null : Number(expiry),
        },
      });
      setCreated(url);
      void copyText(url);
      onDone();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const tpl = templates.find((t) => t.id === templateId);

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!busy) onOpenChange(o); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{created ? "Link ready" : "New link"}</DialogTitle>
          <DialogDescription>
            {created ? `Send this to ${recipientName}. Only someone with the link can open it.` : "Each client gets their own private link, so you can see who has opened and returned it."}
          </DialogDescription>
        </DialogHeader>
        {created ? (
          <div className="space-y-3">
            <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 dark:border-white/[0.1]">
              <span className="min-w-0 flex-1 select-all truncate font-mono text-xs">{created}</span>
              <CopyLinkButton url={created} />
            </div>
            <div className="flex justify-end gap-2">
              {recipientEmail.trim() ? (
                <a
                  className={btnGhost}
                  href={`mailto:${encodeURIComponent(recipientEmail.trim())}?subject=${encodeURIComponent(tpl?.name ?? "Form")}&body=${encodeURIComponent(`Hi ${recipientName},\n\nPlease complete this form:\n${created}\n\nThank you.`)}`}
                >
                  <Mail className="h-3.5 w-3.5" /> Open in email
                </a>
              ) : null}
              <button className={btnPrimary} onClick={() => onOpenChange(false)}>Done</button>
            </div>
          </div>
        ) : (
          <>
            <div className="space-y-3">
              <label className="block space-y-1">
                <span className="text-xs font-medium">Form</span>
                <select className={inputCls} value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
                  {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              </label>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="text-xs font-medium">Client name</span>
                  <input className={inputCls} value={recipientName} onChange={(e) => setRecipientName(e.target.value)} />
                </label>
                <label className="block space-y-1">
                  <span className="text-xs font-medium">Company <span className="font-normal text-muted-foreground">(optional)</span></span>
                  <input className={inputCls} value={recipientCompany} onChange={(e) => setRecipientCompany(e.target.value)} />
                </label>
              </div>
              <label className="block space-y-1">
                <span className="text-xs font-medium">Email <span className="font-normal text-muted-foreground">(optional)</span></span>
                <input className={inputCls} type="email" value={recipientEmail} onChange={(e) => setRecipientEmail(e.target.value)} />
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium">Message <span className="font-normal text-muted-foreground">(optional, shown on the form)</span></span>
                <textarea className={cn(inputCls, "min-h-[60px]")} value={message} onChange={(e) => setMessage(e.target.value)} />
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium">Link expires after</span>
                <select className={inputCls} value={expiry} onChange={(e) => setExpiry(e.target.value)}>
                  {EXPIRY_OPTIONS.map((o) => <option key={o.label} value={o.days === null ? "never" : String(o.days)}>{o.label}</option>)}
                </select>
              </label>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button className={btnGhost} onClick={() => onOpenChange(false)} disabled={busy}>Cancel</button>
              <button className={btnPrimary} onClick={submit} disabled={!templateId || !recipientName.trim() || busy}>
                {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Link2 className="h-3.5 w-3.5" />} Create link
              </button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function EditFieldsDialog({ template, onClose, onSaved }: { template: Template; onClose: () => void; onSaved: () => void }) {
  const updateFn = useServerFn(updateClientFormTemplate);
  const [rows, setRows] = useState(() => template.fields.map((f) => ({ ...f })));
  const [busy, setBusy] = useState(false);

  function patch(name: string, p: Partial<FormField>) {
    setRows((rs) => rs.map((r) => (r.name === name ? { ...r, ...p } : r)));
  }

  async function save() {
    setBusy(true);
    try {
      await updateFn({
        data: {
          id: template.id,
          fieldEdits: rows.map((r) => ({ name: r.name, label: r.label, required: !!r.required, hidden: !!r.hidden })),
        },
      });
      onSaved();
      onClose();
      toast.success("Fields saved");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-hidden sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Fields — {template.name}</DialogTitle>
          <DialogDescription>Rename fields so clients understand them, mark the ones they must fill, and hide boxes meant for your team.</DialogDescription>
        </DialogHeader>
        <div className="max-h-[55vh] overflow-auto rounded-lg border border-border dark:border-white/[0.08]">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-muted text-left text-[11px] uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Page</th>
                <th className="px-3 py-2 font-medium">Label shown to the client</th>
                <th className="px-3 py-2 font-medium">Type</th>
                <th className="px-3 py-2 text-center font-medium">Required</th>
                <th className="px-3 py-2 text-center font-medium">Hidden</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border dark:divide-white/[0.06]">
              {rows.map((r) => (
                <tr key={r.name} className={cn(r.hidden && "opacity-50")}>
                  <td className="px-3 py-1.5 tabular-nums text-muted-foreground">{r.page + 1}</td>
                  <td className="px-3 py-1.5">
                    <input className={cn(inputCls, "py-1")} value={r.label} onChange={(e) => patch(r.name, { label: e.target.value })} title={`PDF field: ${r.name}`} />
                  </td>
                  <td className="px-3 py-1.5 text-xs text-muted-foreground">{r.type === "text" && r.multiline ? "long text" : r.type}</td>
                  <td className="px-3 py-1.5 text-center"><input type="checkbox" checked={!!r.required} onChange={(e) => patch(r.name, { required: e.target.checked })} /></td>
                  <td className="px-3 py-1.5 text-center"><input type="checkbox" checked={!!r.hidden} onChange={(e) => patch(r.name, { hidden: e.target.checked })} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <button className={btnGhost} onClick={onClose} disabled={busy}>Cancel</button>
          <button className={btnPrimary} onClick={save} disabled={busy}>{busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />} Save</button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ResponsesDialog({ link, onClose }: { link: LinkRow; onClose: () => void }) {
  const responsesFn = useServerFn(getClientFormResponses);
  const q = useQuery({ queryKey: ["client-form-responses", link.id], queryFn: () => responsesFn({ data: { linkId: link.id } }), throwOnError: false });
  const fields = q.data?.fields ?? [];
  const responses = q.data?.responses ?? [];

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{link.recipient_name} — {link.client_form_templates?.name}</DialogTitle>
          <DialogDescription>{responses.length > 1 ? `${responses.length} responses, newest first.` : "Their response."}</DialogDescription>
        </DialogHeader>
        <div className="max-h-[62vh] space-y-4 overflow-auto pr-1">
          {q.isLoading ? <div className="flex justify-center py-10"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div> : null}
          {responses.map((r) => {
            const answered = fields.filter((f) => r.values[f.name] !== undefined && r.values[f.name] !== "" && r.values[f.name] !== false);
            return (
              <div key={r.id} className="rounded-xl border border-border p-4 dark:border-white/[0.08]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs text-muted-foreground">
                    {r.kind === "online" ? "Filled online" : "Uploaded a completed copy"} · {new Date(r.createdAt).toLocaleString()}
                    {r.submittedByName ? ` · by ${r.submittedByName}` : ""}
                  </p>
                  {r.pdfUrl ? (
                    <a className={btnPrimary} href={r.pdfUrl} target="_blank" rel="noreferrer"><Download className="h-3.5 w-3.5" /> PDF</a>
                  ) : null}
                </div>
                {answered.length ? (
                  <dl className="mt-3 grid gap-x-4 gap-y-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
                    {answered.map((f) => (
                      <div key={f.name} className="contents">
                        <dt className="text-xs text-muted-foreground">{f.label}</dt>
                        <dd className="whitespace-pre-wrap break-words text-sm">{r.values[f.name] === true ? "Yes" : String(r.values[f.name])}</dd>
                      </div>
                    ))}
                  </dl>
                ) : (
                  <p className="mt-3 text-sm text-muted-foreground">No answers could be read from this file — open the PDF to see it.</p>
                )}
              </div>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
