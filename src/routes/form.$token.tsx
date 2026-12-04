import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useMemo, useRef, useState } from "react";
import { Check, CheckCircle2, Download, FileText, Loader2, PenLine, Search, UploadCloud, XCircle } from "lucide-react";

import { cn } from "@/lib/utils";
import {
  createPublicClientFormUploadUrl, getPublicClientForm, recordPublicClientFormUpload, submitPublicClientForm,
} from "@/lib/client-forms/client-forms.functions";
import {
  MULTI_SEPARATOR,
  invalidFields,
  missingRequiredFields,
  splitMulti,
  type FormField,
  type FormValues,
} from "@/lib/client-forms/client-forms.shared";

export const Route = createFileRoute("/form/$token")({
  head: () => ({ meta: [{ title: "Complete your form" }, { name: "robots", content: "noindex, nofollow" }] }),
  component: PublicFormPage,
});

const inputCls =
  "w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/30 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100";

function PublicFormPage() {
  const { token } = Route.useParams();
  const getFn = useServerFn(getPublicClientForm);
  const q = useQuery({ queryKey: ["public-client-form", token], queryFn: () => getFn({ data: { token } }), retry: false, refetchOnWindowFocus: false });

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <div className="mx-auto max-w-3xl px-4 py-8 sm:py-12">
        {q.isLoading ? (
          <div className="flex justify-center py-24"><Loader2 className="h-6 w-6 animate-spin text-slate-400" /></div>
        ) : q.isError || !q.data || q.data.state === "not_found" ? (
          <Notice icon={XCircle} title="This link isn't valid" body="Check you copied the whole link, or ask the sender for a new one." />
        ) : q.data.state === "closed" ? (
          <Notice icon={XCircle} title="This link is no longer active" body={`It has expired or been withdrawn. Please ask ${q.data.businessName ?? "the sender"} for a new link.`} />
        ) : (
          <OpenForm token={token} form={q.data} />
        )}
      </div>
    </div>
  );
}

function Notice({ icon: Icon, title, body }: { icon: React.ElementType; title: string; body: string }) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm dark:border-slate-800 dark:bg-slate-900">
      <Icon className="mx-auto h-8 w-8 text-slate-400" />
      <h1 className="mt-3 text-lg font-semibold">{title}</h1>
      <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">{body}</p>
    </div>
  );
}

type OpenFormData = Extract<Awaited<ReturnType<typeof getPublicClientForm>>, { state: "open" }>;

function OpenForm({ token, form }: { token: string; form: OpenFormData }) {
  const hasFields = form.fields.length > 0;
  const [mode, setMode] = useState<"online" | "upload">(hasFields ? "online" : "upload");
  const [done, setDone] = useState<{ pdfUrl: string | null } | null>(null);
  const [resubmitting, setResubmitting] = useState(false);

  const header = (
    <div className="mb-6">
      {form.businessName ? <p className="text-xs font-semibold uppercase tracking-wider text-blue-600 dark:text-blue-400">{form.businessName}</p> : null}
      <h1 className="mt-1 text-2xl font-bold tracking-tight text-balance">{form.formName}</h1>
      <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
        Hi {form.recipientName}, please complete this form{form.source === "web" ? "." : " and send it back here."}
      </p>
      {form.message ? <p className="mt-3 whitespace-pre-wrap rounded-xl bg-blue-50 px-4 py-3 text-sm text-slate-700 dark:bg-blue-950/40 dark:text-slate-300">{form.message}</p> : null}
      {form.description ? <p className="mt-3 whitespace-pre-wrap text-sm text-slate-600 dark:text-slate-400">{form.description}</p> : null}
    </div>
  );

  if (done) {
    return (
      <>
        {header}
        <div className="rounded-2xl border border-emerald-200 bg-white p-8 text-center shadow-sm dark:border-emerald-900 dark:bg-slate-900">
          <CheckCircle2 className="mx-auto h-9 w-9 text-emerald-500" />
          <h2 className="mt-3 text-lg font-semibold">Thank you — your form has been sent</h2>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">{form.businessName ?? "The team"} will be in touch if anything else is needed.</p>
          {done.pdfUrl ? (
            <a href={done.pdfUrl} className="mt-5 inline-flex items-center gap-2 rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800">
              <Download className="h-4 w-4" /> Download your completed copy
            </a>
          ) : null}
        </div>
      </>
    );
  }

  if (form.submitted && !resubmitting) {
    return (
      <>
        {header}
        <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <CheckCircle2 className="mx-auto h-8 w-8 text-emerald-500" />
          <h2 className="mt-3 text-lg font-semibold">You've already sent this form</h2>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">Need to change something? You can send an updated copy.</p>
          <button onClick={() => setResubmitting(true)} className="mt-5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700">Send an updated copy</button>
        </div>
      </>
    );
  }

  return (
    <>
      {header}
      {hasFields && form.source !== "web" ? (
        <div className="mb-5 inline-flex rounded-xl bg-slate-200/70 p-1 dark:bg-slate-800" role="tablist">
          {([
            ["online", PenLine, "Fill in online"],
            ["upload", UploadCloud, "Upload a completed PDF"],
          ] as const).map(([m, Icon, label]) => (
            <button
              key={m}
              role="tab"
              aria-selected={mode === m}
              onClick={() => setMode(m)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors",
                mode === m ? "bg-white text-slate-900 shadow-sm dark:bg-slate-950 dark:text-slate-100" : "text-slate-600 dark:text-slate-400",
              )}
            >
              <Icon className="h-4 w-4" /> {label}
            </button>
          ))}
        </div>
      ) : null}
      {mode === "online" && hasFields ? (
        <OnlineForm token={token} form={form} onDone={(pdfUrl) => setDone({ pdfUrl })} />
      ) : (
        <UploadCopy token={token} form={form} onDone={() => setDone({ pdfUrl: null })} />
      )}
    </>
  );
}

function OnlineForm({ token, form, onDone }: { token: string; form: OpenFormData; onDone: (pdfUrl: string | null) => void }) {
  const submitFn = useServerFn(submitPublicClientForm);
  const [values, setValues] = useState<FormValues>(form.initialValues);
  const [name, setName] = useState(form.recipientName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showMissing, setShowMissing] = useState(false);

  const isWeb = form.source === "web";
  const pages = useMemo(() => {
    const byPage = new Map<number, FormField[]>();
    for (const f of form.fields) byPage.set(f.page, [...(byPage.get(f.page) ?? []), f]);
    return [...byPage.entries()].sort((a, b) => a[0] - b[0]);
  }, [form.fields]);
  const missing = missingRequiredFields(form.fields, values);
  const invalid = invalidFields(form.fields, values);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (missing.length) { setShowMissing(true); setError(`Please complete: ${missing.slice(0, 4).join(", ")}${missing.length > 4 ? "…" : ""}`); return; }
    if (invalid.length) { setShowMissing(true); setError(`Please check: ${invalid.slice(0, 4).join(", ")}`); return; }
    setBusy(true);
    setError(null);
    try {
      const res = await submitFn({ data: { token, values, submittedByName: isWeb ? undefined : name.trim() || undefined } });
      onDone(res.filledPdfUrl ?? null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-5">
      {pages.map(([page, fields]) => (
        <section key={page} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
          {fields[0]?.section ? (
            <h2 className="mb-4 flex items-baseline gap-2 text-base font-semibold">
              <span className="text-xs font-medium tabular-nums text-blue-600 dark:text-blue-400">{page + 1}/{pages.length}</span>
              {fields[0].section}
            </h2>
          ) : pages.length > 1 ? (
            <h2 className="mb-4 text-xs font-semibold uppercase tracking-wider text-slate-500">Page {page + 1}</h2>
          ) : null}
          <div className="space-y-4">
            {fields.map((f) => (
              <FieldInput
                key={f.name}
                field={f}
                value={values[f.name]}
                invalid={showMissing && (missing.includes(f.label) || invalid.includes(f.label))}
                onChange={(v) => setValues((prev) => ({ ...prev, [f.name]: v }))}
              />
            ))}
          </div>
        </section>
      ))}

      {isWeb ? null : <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">Your name</span>
          <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        {form.blankPdfUrl ? (
          <p className="mt-3 text-xs text-slate-500">
            Prefer the original? <a href={form.blankPdfUrl} className="font-medium text-blue-600 underline-offset-2 hover:underline dark:text-blue-400">Download the blank PDF</a>.
          </p>
        ) : null}
      </section>}

      {error ? <p className="rounded-lg bg-red-50 px-4 py-2.5 text-sm text-red-700 dark:bg-red-950/40 dark:text-red-300">{error}</p> : null}
      <button type="submit" disabled={busy} className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-60 sm:w-auto">
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
        {busy ? "Sending…" : "Send form"}
      </button>
    </form>
  );
}

function FieldInput({ field: f, value, invalid, onChange }: { field: FormField; value: string | boolean | undefined; invalid: boolean; onChange: (v: string | boolean) => void }) {
  const label = (
    <span className="block">
      <span className="text-sm font-medium">
        {f.label}
        {f.required ? <span className="ml-0.5 text-red-500">*</span> : null}
      </span>
      {f.help ? <span className="mt-0.5 block text-xs text-slate-500 dark:text-slate-400">{f.help}</span> : null}
    </span>
  );
  const ring = invalid ? "border-red-400 ring-2 ring-red-400/30" : "";

  if (f.type === "multiselect" && f.options?.length) {
    return <MultiSelect field={f} label={label} value={typeof value === "string" ? value : ""} invalid={invalid} onChange={onChange} />;
  }
  if (f.type === "email" || f.type === "tel" || f.type === "date") {
    return (
      <label className="block space-y-1.5">
        {label}
        <input
          type={f.type}
          inputMode={f.type === "tel" ? "tel" : f.type === "email" ? "email" : undefined}
          autoComplete={f.type === "email" ? "email" : f.type === "tel" ? "tel" : undefined}
          className={cn(inputCls, ring)}
          placeholder={f.placeholder}
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value)}
        />
      </label>
    );
  }

  if (f.type === "checkbox") {
    return (
      <label className="flex cursor-pointer items-start gap-2.5">
        <input type="checkbox" className={cn("mt-0.5 h-4 w-4 rounded border-slate-300 accent-blue-600", invalid && "outline outline-2 outline-red-400")} checked={value === true} onChange={(e) => onChange(e.target.checked)} />
        {label}
      </label>
    );
  }
  if (f.type === "radio" && f.options?.length) {
    return (
      <fieldset className="space-y-1.5">
        <legend>{label}</legend>
        <div className="flex flex-wrap gap-x-5 gap-y-1.5">
          {f.options.map((o) => (
            <label key={o} className="flex items-center gap-2 text-sm">
              <input type="radio" name={f.name} className="accent-blue-600" checked={value === o} onChange={() => onChange(o)} /> {o}
            </label>
          ))}
        </div>
      </fieldset>
    );
  }
  if (f.type === "select" && f.options?.length) {
    return (
      <label className="block space-y-1.5">
        {label}
        <select className={cn(inputCls, ring)} value={typeof value === "string" ? value : ""} onChange={(e) => onChange(e.target.value)}>
          <option value="">Choose…</option>
          {f.options.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
      </label>
    );
  }
  return (
    <label className="block space-y-1.5">
      {label}
      {f.multiline ? (
        <textarea className={cn(inputCls, "min-h-[96px]", ring)} placeholder={f.placeholder} maxLength={f.maxLength} value={typeof value === "string" ? value : ""} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <input className={cn(inputCls, ring)} placeholder={f.placeholder} maxLength={f.maxLength} value={typeof value === "string" ? value : ""} onChange={(e) => onChange(e.target.value)} />
      )}
    </label>
  );
}

/** Pick any number of options. Long lists (the trades) get a search box and a scrolling list. */
function MultiSelect({
  field: f,
  label,
  value,
  invalid,
  onChange,
}: {
  field: FormField;
  label: React.ReactNode;
  value: string;
  invalid: boolean;
  onChange: (v: string) => void;
}) {
  const options = f.options ?? [];
  const chosen = splitMulti(value);
  const [query, setQuery] = useState("");
  const toggle = (o: string) =>
    onChange((chosen.includes(o) ? chosen.filter((c) => c !== o) : [...chosen, o]).join(MULTI_SEPARATOR));

  if (options.length <= 12) {
    return (
      <fieldset className="space-y-2">
        <legend className="mb-1.5">{label}</legend>
        <div className={cn("flex flex-wrap gap-2", invalid && "rounded-lg outline outline-2 outline-offset-4 outline-red-400")}>
          {options.map((o) => {
            const on = chosen.includes(o);
            return (
              <button
                key={o}
                type="button"
                aria-pressed={on}
                onClick={() => toggle(o)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm transition-colors",
                  on
                    ? "border-blue-600 bg-blue-600 text-white"
                    : "border-slate-300 bg-white text-slate-700 hover:border-slate-400 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-200",
                )}
              >
                {on ? <Check className="h-3.5 w-3.5" /> : null}
                {o}
              </button>
            );
          })}
        </div>
      </fieldset>
    );
  }

  const q = query.trim().toLowerCase();
  const shown = q ? options.filter((o) => o.toLowerCase().includes(q)) : options;
  return (
    <fieldset className="space-y-2">
      <legend className="mb-1.5">{label}</legend>
      {chosen.length ? (
        <div className="flex flex-wrap gap-1.5">
          {chosen.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => toggle(c)}
              className="inline-flex items-center gap-1 rounded-full bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700"
              aria-label={`Remove ${c}`}
            >
              {c} <XCircle className="h-3.5 w-3.5 opacity-80" />
            </button>
          ))}
        </div>
      ) : null}
      <div className={cn("rounded-lg border border-slate-300 dark:border-slate-600", invalid && "border-red-400 ring-2 ring-red-400/30")}>
        <div className="flex items-center gap-2 border-b border-slate-200 px-3 dark:border-slate-700">
          <Search className="h-4 w-4 shrink-0 text-slate-400" />
          <input
            className="w-full bg-transparent py-2 text-sm outline-none placeholder:text-slate-400"
            placeholder="Search…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={`Search ${f.label}`}
          />
        </div>
        <div className="max-h-56 overflow-y-auto p-1">
          {shown.length === 0 ? (
            <p className="px-2 py-3 text-sm text-slate-500">No match — choose "Other" and add it in the notes.</p>
          ) : (
            shown.map((o) => (
              <label key={o} className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm hover:bg-slate-50 dark:hover:bg-slate-800">
                <input type="checkbox" className="h-4 w-4 accent-blue-600" checked={chosen.includes(o)} onChange={() => toggle(o)} />
                {o}
              </label>
            ))
          )}
        </div>
      </div>
    </fieldset>
  );
}

function UploadCopy({ token, form, onDone }: { token: string; form: OpenFormData; onDone: () => void }) {
  const urlFn = useServerFn(createPublicClientFormUploadUrl);
  const recordFn = useServerFn(recordPublicClientFormUpload);
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState(form.recipientName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  function pick(f: File | undefined) {
    if (!f) return;
    if (!/\.pdf$/i.test(f.name) && f.type !== "application/pdf") { setError("Please choose a PDF file."); return; }
    if (f.size > 26_214_400) { setError("That file is over 25 MB."); return; }
    setError(null);
    setFile(f);
  }

  async function send() {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const { signedUrl, storagePath } = await urlFn({ data: { token, fileName: file.name } });
      const put = await fetch(signedUrl, { method: "PUT", body: file, headers: { "Content-Type": "application/pdf" } });
      if (!put.ok) throw new Error("The upload failed. Please try again.");
      await recordFn({ data: { token, storagePath, fileName: file.name, submittedByName: name.trim() || undefined } });
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
        <h2 className="text-sm font-semibold">1. Download the form</h2>
        <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">Open it in any PDF reader, fill it in and save it.</p>
        {form.blankPdfUrl ? (
          <a href={form.blankPdfUrl} className="mt-3 inline-flex items-center gap-2 rounded-lg border border-slate-300 px-3.5 py-2 text-sm font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800">
            <Download className="h-4 w-4" /> Download PDF
          </a>
        ) : null}
      </section>
      <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
        <h2 className="text-sm font-semibold">2. Upload your completed copy</h2>
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => { e.preventDefault(); pick(e.dataTransfer.files[0]); }}
          className="mt-3 flex w-full flex-col items-center rounded-xl border-2 border-dashed border-slate-300 px-4 py-8 text-center hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800/50"
        >
          {file ? <FileText className="h-6 w-6 text-blue-500" /> : <UploadCloud className="h-6 w-6 text-slate-400" />}
          <span className="mt-2 text-sm font-medium">{file ? file.name : "Drop your PDF here or click to choose"}</span>
        </button>
        <input ref={inputRef} type="file" accept="application/pdf,.pdf" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
        <label className="mt-4 block space-y-1.5">
          <span className="text-sm font-medium">Your name</span>
          <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
      </section>
      {error ? <p className="rounded-lg bg-red-50 px-4 py-2.5 text-sm text-red-700 dark:bg-red-950/40 dark:text-red-300">{error}</p> : null}
      <button onClick={send} disabled={!file || busy} className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-60 sm:w-auto">
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <UploadCloud className="h-4 w-4" />}
        {busy ? "Sending…" : "Send completed form"}
      </button>
    </div>
  );
}
