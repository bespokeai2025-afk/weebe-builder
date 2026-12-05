/**
 * Add a potential client by hand: who they are, their industry, where the lead came from, which
 * salesperson owns it, what they need and which of their systems we'd have to connect to.
 * Used on the Leads and Pipeline pages.
 */
import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { CreatableCombobox } from "@/components/ui/creatable-combobox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { createSalesLead, getSalesIntakeOptions } from "@/lib/leads/sales-intake.functions";
import { SalesIntakeListsDialog } from "@/components/leads/SalesIntakeListsDialog";
import { ReadinessBar } from "@/components/leads/ReadinessBar";
import {
  STARTING_STAGES,
  emptySalesLeadDraft,
  type BusinessOperations,
  type YesNoUnsure,
  invalidSalesLeadFields,
  missingSalesLeadFields,
  type IntegrationNeed,
  type SalesLeadDraft,
  type StartingStage,
} from "@/lib/leads/sales-intake.shared";
import { stageLabel } from "@/lib/pipeline/pipeline-stages.shared";

type Duplicate = { id: string; name: string | null; company: string | null; matchedOn: "phone" | "email" };

export function AddLeadDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (leadId: string) => void;
}) {
  const qc = useQueryClient();
  const optionsFn = useServerFn(getSalesIntakeOptions);
  const createFn = useServerFn(createSalesLead);

  const optionsQ = useQuery({
    queryKey: ["sales-intake-options"],
    queryFn: () => optionsFn(),
    enabled: open,
    staleTime: 5 * 60_000,
    throwOnError: false,
  });
  const options = optionsQ.data;

  const [draft, setDraft] = useState<SalesLeadDraft>(() => emptySalesLeadDraft());
  const [triedSubmit, setTriedSubmit] = useState(false);
  const [duplicate, setDuplicate] = useState<Duplicate | null>(null);
  const [listsOpen, setListsOpen] = useState(false);
  const setOp = <K extends keyof BusinessOperations>(key: K, value: BusinessOperations[K]) =>
    setDraft((d) => ({ ...d, operations: { ...d.operations, [key]: value } }));
  const set = <K extends keyof SalesLeadDraft>(key: K, value: SalesLeadDraft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    if (key === "phone" || key === "email") setDuplicate(null);
  };

  // Pre-fill the signed-in user as the sales agent.
  useEffect(() => {
    if (open && options?.me && !draft.salesAgent) set("salesAgent", options.me);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, options?.me]);

  const reset = () => {
    setDraft(emptySalesLeadDraft(options?.me ?? null));
    setTriedSubmit(false);
    setDuplicate(null);
  };

  const missing = missingSalesLeadFields(draft);
  const invalid = invalidSalesLeadFields(draft);
  const flag = (label: string) => triedSubmit && (missing.includes(label) || invalid.includes(label));

  const create = useMutation({
    mutationFn: (allowDuplicate: boolean) => createFn({ data: { draft, allowDuplicate } }),
    onSuccess: (res) => {
      if (res.status === "duplicate") {
        setDuplicate(res.duplicate);
        return;
      }
      toast.success("Lead added", res.assignWarning ? { description: res.assignWarning } : undefined);
      for (const key of ["pipeline-leads", "pipeline-conversion", "sales-intake-options"]) {
        qc.invalidateQueries({ queryKey: [key] });
      }
      onCreated?.(res.id);
      reset();
      onOpenChange(false);
    },
    onError: (e: Error) => toast.error("Could not add lead", { description: e.message }),
  });

  const submit = (allowDuplicate = false) => {
    setTriedSubmit(true);
    if (missing.length || invalid.length) return;
    create.mutate(allowDuplicate);
  };

  // ── Integrations ─────────────────────────────────────────────────────────
  const kinds = useMemo(() => {
    const base = options?.integrationKinds ?? [];
    const extra = draft.integrations.filter((i) => !base.some((b) => b.kind.toLowerCase() === i.kind.toLowerCase()));
    return [...base, ...extra.map((e) => ({ kind: e.kind, tools: [] as string[] }))];
  }, [options?.integrationKinds, draft.integrations]);
  const picked = (kind: string) => draft.integrations.find((i) => i.kind.toLowerCase() === kind.toLowerCase());
  const toggleKind = (kind: string, on: boolean) =>
    set(
      "integrations",
      on
        ? [...draft.integrations, { kind, tools: [] }]
        : draft.integrations.filter((i) => i.kind.toLowerCase() !== kind.toLowerCase()),
    );
  const setTools = (kind: string, tools: string[]) =>
    set(
      "integrations",
      draft.integrations.map((i): IntegrationNeed => (i.kind.toLowerCase() === kind.toLowerCase() ? { ...i, tools } : i)),
    );

  const agentNames = (options?.salesAgents ?? []).map((a) => a.name);

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) reset();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Add a lead</DialogTitle>
          <DialogDescription>
            Fields marked <span className="text-destructive">*</span> are required. In the lists, pick an option or type a
            new one — it'll be offered again next time.{" "}
            {options && (
              <button type="button" className="font-medium text-foreground underline underline-offset-2" onClick={() => setListsOpen(true)}>
                Edit lists
              </button>
            )}
          </DialogDescription>
        </DialogHeader>

        {optionsQ.isError && (
          <p className="text-xs text-destructive">Couldn't load the option lists. You can still type your own values.</p>
        )}

        <div className="space-y-5">
          <FormSection title="Contact">
            <Field label="Contact name" required invalid={flag("Contact name")}>
              <Input id="al-name" value={draft.full_name} onChange={(e) => set("full_name", e.target.value)} placeholder="Jane Smith" className="h-8 text-sm" autoFocus />
            </Field>
            <Field label="Mobile number" required invalid={flag("Mobile number")} hint="Calls, texts and WhatsApp replies are matched to the lead by this number.">
              <Input id="al-phone" type="tel" value={draft.phone} onChange={(e) => set("phone", e.target.value)} placeholder="Mobile number" className="h-8 text-sm" />
            </Field>
            <Field label="Business name" required invalid={flag("Business name")}>
              <Input id="al-company" value={draft.company_name} onChange={(e) => set("company_name", e.target.value)} placeholder="Business name" className="h-8 text-sm" />
            </Field>
            <Field label="Email" invalid={flag("Email")}>
              <Input id="al-email" type="email" value={draft.email} onChange={(e) => set("email", e.target.value)} placeholder="name@company.com" className="h-8 text-sm" />
            </Field>
          </FormSection>

          <FormSection title="Business">
            <Field label="Industry" required invalid={flag("Industry")}>
              <CreatableCombobox id="al-industry" noun="industry" options={options?.industries ?? []} value={draft.industry} onChange={(v) => set("industry", v)} placeholder="Choose or type an industry" aria-invalid={flag("Industry")} />
            </Field>
            <Field label="Town or postcode">
              <Input id="al-area" value={draft.area} onChange={(e) => set("area", e.target.value)} placeholder="Town or postcode" className="h-8 text-sm" />
            </Field>
            <Field label="Team size">
              <CreatableCombobox id="al-team" noun="team size" options={options?.teamSizes ?? []} value={draft.teamSize} onChange={(v) => set("teamSize", v)} placeholder="Choose team size" />
            </Field>
          </FormSection>

          <FormSection title="Sales">
            <Field label="Lead source" required invalid={flag("Lead source")}>
              <CreatableCombobox id="al-source" noun="lead source" options={options?.leadSources ?? []} value={draft.leadSource} onChange={(v) => set("leadSource", v)} placeholder="Where did this lead come from?" aria-invalid={flag("Lead source")} />
            </Field>
            <Field
              label="Sales agent"
              required
              invalid={flag("Sales agent")}
              hint={draft.salesAgent && !draft.salesAgent.userId ? "Not a user of this workspace — the name is recorded, the lead isn't assigned." : undefined}
            >
              <CreatableCombobox
                id="al-agent"
                noun="sales agent"
                options={agentNames}
                value={draft.salesAgent?.name ?? ""}
                onChange={(name) =>
                  set("salesAgent", name ? (options?.salesAgents.find((a) => a.name === name) ?? { name, userId: null }) : null)
                }
                placeholder="Who is handling this lead?"
                aria-invalid={flag("Sales agent")}
              />
            </Field>
            <Field label="Starting stage">
              <Select value={draft.stage} onValueChange={(v) => set("stage", v as StartingStage)}>
                <SelectTrigger id="al-stage" className="h-8 text-sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {STARTING_STAGES.map((s) => (
                    <SelectItem key={s} value={s}>
                      {stageLabel(s)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </FormSection>

          <FormSection title="What they need" single>
            <Field label="What do they want it for?" hint="Pick all that apply, or type your own.">
              <CreatableCombobox multiple id="al-needs" noun="need" options={options?.needs ?? []} value={draft.needs} onChange={(v) => set("needs", v)} placeholder="Pick or type what they need" />
            </Field>
          </FormSection>

          <FormSection title="Integrations required" single>
            <p className="-mt-1 text-[11px] text-muted-foreground">
              {kinds.length
                ? "Tick each system we'd need to connect to, then pick or type the tool they use."
                : "No integration types yet. Add one below, or set your list with Edit lists."}
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
              {kinds.map((k) => {
                const sel = picked(k.kind);
                const cid = `al-int-${k.kind.replace(/\W+/g, "-").toLowerCase()}`;
                return (
                  <div key={k.kind} className={cn("rounded-md border p-2", sel ? "border-primary/40 bg-primary/[0.03]" : "border-border")}>
                    <div className="flex items-center gap-2">
                      <Checkbox id={cid} checked={!!sel} onCheckedChange={(c) => toggleKind(k.kind, c === true)} />
                      <Label htmlFor={cid} className="cursor-pointer text-xs font-medium">
                        {k.kind}
                      </Label>
                    </div>
                    {sel && (
                      <CreatableCombobox
                        multiple
                        className="mt-2"
                        noun={`${k.kind} tool`}
                        options={k.tools}
                        value={sel.tools}
                        onChange={(tools) => setTools(k.kind, tools)}
                        placeholder={`Which ${k.kind.toLowerCase()}?`}
                      />
                    )}
                  </div>
                );
              })}
            </div>
            <div className="max-w-xs">
              <CreatableCombobox
                noun="integration type"
                options={[]}
                value=""
                onChange={(kind) => kind && !picked(kind) && toggleKind(kind, true)}
                placeholder="+ Add another integration type"
                searchPlaceholder="Type an integration type, e.g. Stock control"
              />
            </div>
          </FormSection>

          <FormSection title="How they operate">
            <Field label="Opening hours">
              <Input id="al-hours" value={draft.operations.openingHours} onChange={(e) => setOp("openingHours", e.target.value)} placeholder="e.g. Mon–Fri 8–5, Sat 9–1" className="h-8 text-sm" />
            </Field>
            <Field label="Out-of-hours calls">
              <CreatableCombobox id="al-ooh" noun="option" options={options?.outOfHours ?? []} value={draft.operations.outOfHours} onChange={(v) => setOp("outOfHours", v)} placeholder="What should happen after hours?" />
            </Field>
            <Field label="Main business number" hint="The number their customers call today.">
              <Input id="al-bizphone" type="tel" value={draft.operations.businessNumber} onChange={(e) => setOp("businessNumber", e.target.value)} placeholder="Business phone number" className="h-8 text-sm" />
            </Field>
            <Field label="Phone setup">
              <CreatableCombobox id="al-phonesetup" noun="phone setup" options={options?.phoneSetups ?? []} value={draft.operations.phoneSetup} onChange={(v) => setOp("phoneSetup", v)} placeholder="Mobile, landline, VoIP…" />
            </Field>
            <Field label="Can they forward calls to us?" hint="If not, they'll need a new number.">
              <YesNoSelect id="al-forward" value={draft.operations.canForwardCalls} onChange={(v) => setOp("canForwardCalls", v)} />
            </Field>
            <Field label="Who answers calls now">
              <CreatableCombobox id="al-answerer" noun="option" options={options?.callAnswerers ?? []} value={draft.operations.callAnswerer} onChange={(v) => setOp("callAnswerer", v)} placeholder="Owner, office staff, voicemail…" />
            </Field>
            <Field label="Calls per week" invalid={flag("Calls per week")}>
              <Input id="al-calls" inputMode="numeric" value={draft.operations.callsPerWeek} onChange={(e) => setOp("callsPerWeek", e.target.value)} placeholder="Roughly" className="h-8 text-sm" />
            </Field>
            <Field label="Missed calls per week" invalid={flag("Missed calls per week")}>
              <Input id="al-missed" inputMode="numeric" value={draft.operations.missedCallsPerWeek} onChange={(e) => setOp("missedCallsPerWeek", e.target.value)} placeholder="Roughly" className="h-8 text-sm" />
            </Field>
            <Field label="Number for urgent transfers">
              <Input id="al-transfer" type="tel" value={draft.operations.transferNumber} onChange={(e) => setOp("transferNumber", e.target.value)} placeholder="Who takes urgent calls" className="h-8 text-sm" />
            </Field>
            <Field label="Send new enquiries to">
              <Input id="al-notify" value={draft.operations.enquiryContact} onChange={(e) => setOp("enquiryContact", e.target.value)} placeholder="Email or mobile" className="h-8 text-sm" />
            </Field>
            <Field label="Typical appointment length">
              <Input id="al-apptlen" value={draft.operations.appointmentLength} onChange={(e) => setOp("appointmentLength", e.target.value)} placeholder="e.g. 30 minutes" className="h-8 text-sm" />
            </Field>
            <Field label="Website">
              <Input id="al-web" value={draft.operations.website} onChange={(e) => setOp("website", e.target.value)} placeholder="https://" className="h-8 text-sm" />
            </Field>
            <Field label="Google Business Profile" hint="Their services, hours and areas — used to build the agent's knowledge.">
              <Input id="al-gbp" value={draft.operations.googleProfile} onChange={(e) => setOp("googleProfile", e.target.value)} placeholder="Link to their profile" className="h-8 text-sm" />
            </Field>
          </FormSection>

          <FormSection title="Going live">
            <Field label="Talking to the decision maker?">
              <YesNoSelect id="al-dm" value={draft.operations.decisionMaker} onChange={(v) => setOp("decisionMaker", v)} />
            </Field>
            <Field label="Target go-live date" invalid={flag("Go-live date")}>
              <Input id="al-golive" type="date" value={draft.operations.goLiveDate} onChange={(e) => setOp("goLiveDate", e.target.value)} className="h-8 text-sm" />
            </Field>
            <div className="sm:col-span-2">
              <ReadinessBar operations={draft.operations} />
            </div>
          </FormSection>

          <FormSection title="Follow-up">
            <Field label="Next step">
              <Input id="al-next" value={draft.nextStep} onChange={(e) => set("nextStep", e.target.value)} placeholder="Send pricing, book a demo…" className="h-8 text-sm" />
            </Field>
            <Field label="Follow up on" invalid={flag("Follow-up date")}>
              <Input id="al-date" type="date" value={draft.followUpDate} onChange={(e) => set("followUpDate", e.target.value)} className="h-8 text-sm" />
            </Field>
          </FormSection>

          <FormSection title="Notes" single>
            <Textarea id="al-notes" value={draft.notes} onChange={(e) => set("notes", e.target.value)} placeholder="Anything else worth knowing — budget, timescales, who else is involved…" rows={3} className="text-sm" />
          </FormSection>
        </div>

        {duplicate && (
          <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            <div className="space-y-2">
              <p>
                A lead with this {duplicate.matchedOn === "phone" ? "mobile number" : "email"} already exists:{" "}
                <strong>{duplicate.name || duplicate.company || "Unnamed lead"}</strong>
                {duplicate.name && duplicate.company ? ` (${duplicate.company})` : ""}.
              </p>
              <div className="flex gap-2">
                <Button asChild size="sm" variant="outline" className="h-7 text-xs">
                  <Link to="/leads" search={{ id: duplicate.id }} onClick={() => onOpenChange(false)}>
                    Open existing lead
                  </Link>
                </Button>
                <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => submit(true)} disabled={create.isPending}>
                  Add as a new lead anyway
                </Button>
              </div>
            </div>
          </div>
        )}

        {options && <SalesIntakeListsDialog open={listsOpen} onOpenChange={setListsOpen} lists={options.lists} />}

        <DialogFooter className="items-center gap-2 sm:justify-between">
          <p className="text-[11px] text-muted-foreground">
            {triedSubmit && (missing.length || invalid.length) ? (
              <span className="text-destructive">
                {missing.length ? `Still needed: ${missing.join(", ")}.` : ""}
                {invalid.length ? ` Check: ${invalid.join(", ")}.` : ""}
              </span>
            ) : (
              "If auto-call is on for this workspace, a qualification call may start straight away."
            )}
          </p>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={create.isPending}>
              Cancel
            </Button>
            <Button size="sm" onClick={() => submit(false)} disabled={create.isPending}>
              {create.isPending ? (
                <>
                  <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                  Adding…
                </>
              ) : (
                "Add lead"
              )}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function FormSection({ title, single, children }: { title: string; single?: boolean; children: React.ReactNode }) {
  return (
    <fieldset className="space-y-3">
      <legend className="mb-2 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">{title}</legend>
      <div className={cn("grid gap-3", !single && "sm:grid-cols-2")}>{children}</div>
    </fieldset>
  );
}

function Field({
  label,
  required,
  invalid,
  hint,
  children,
}: {
  label: string;
  required?: boolean;
  invalid?: boolean;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1">
      <Label className={cn("text-xs", invalid && "text-destructive")}>
        {label}
        {required && <span className="text-destructive"> *</span>}
      </Label>
      {children}
      {hint && <p className="text-[10px] leading-snug text-muted-foreground">{hint}</p>}
    </div>
  );
}

function YesNoSelect({ id, value, onChange }: { id: string; value: YesNoUnsure; onChange: (v: YesNoUnsure) => void }) {
  return (
    <Select value={value || "unset"} onValueChange={(v) => onChange(v === "unset" ? "" : (v as YesNoUnsure))}>
      <SelectTrigger id={id} className="h-8 text-sm">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="unset">Not asked</SelectItem>
        <SelectItem value="yes">Yes</SelectItem>
        <SelectItem value="no">No</SelectItem>
        <SelectItem value="not_sure">Not sure</SelectItem>
      </SelectContent>
    </Select>
  );
}
