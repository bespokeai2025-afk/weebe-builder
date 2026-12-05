/**
 * Add a potential client by hand: who they are, their industry, where the lead came from, which
 * salesperson owns it, what they need and which of their systems we'd have to connect to.
 * Used on the Leads and Pipeline pages.
 */
import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check, Loader2, Plus, Trash2 } from "lucide-react";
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
  type BusinessDetails,
  type BusinessOperations,
  type PricingDetails,
  type Proposal,
  type ServicePrice,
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
  const setBiz = <K extends keyof BusinessDetails>(key: K, value: BusinessDetails[K]) =>
    setDraft((d) => ({ ...d, business: { ...d.business, [key]: value } }));
  const setPricing = <K extends keyof PricingDetails>(key: K, value: PricingDetails[K]) =>
    setDraft((d) => ({ ...d, pricing: { ...d.pricing, [key]: value } }));
  const setProposal = <K extends keyof Proposal>(key: K, value: Proposal[K]) =>
    setDraft((d) => ({ ...d, proposal: { ...d.proposal, [key]: value } }));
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
  const progress = sectionProgress(draft);
  const dirty = JSON.stringify(draft) !== JSON.stringify(emptySalesLeadDraft(options?.me ?? null));
  const [step, setStep] = useState<SectionId>("essentials");
  const stepIndex = SECTIONS.findIndex((x) => x.id === step);

  const trySubmit = (allowDuplicate = false) => {
    setTriedSubmit(true);
    if (missing.length || invalid.length) {
      // Take them to the first section with a problem.
      const target = missing.length ? "essentials" : (SECTIONS.find((x) => invalid.some((f) => x.fields.includes(f)))?.id ?? step);
      setStep(target);
      return;
    }
    submit(allowDuplicate);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) {
          reset();
          setStep("essentials");
        }
      }}
    >
      <DialogContent
        className="flex h-[min(760px,92dvh)] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl"
        // A half-filled form shouldn't vanish on a stray click outside it.
        onInteractOutside={(e) => dirty && e.preventDefault()}
      >
        <DialogHeader className="border-b px-5 py-4 text-left">
          <DialogTitle>Add a lead</DialogTitle>
          <DialogDescription>
            Only <strong className="font-medium text-foreground">Essentials</strong> are required. Fill in what you know now — you
            can add the rest later.
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-h-0 flex-1 grid-rows-[auto_1fr] sm:grid-cols-[210px_1fr] sm:grid-rows-1">
          {/* Section navigator: a row of chips on phones, a list beside the form on wider screens. */}
          <nav aria-label="Sections" className="border-b sm:border-b-0 sm:border-r">
            <ol className="flex gap-1 overflow-x-auto p-2 sm:flex-col sm:overflow-visible sm:p-3">
              {SECTIONS.map((sec, i) => {
                const pr = progress[sec.id];
                const hasError = triedSubmit && (sec.id === "essentials" ? missing.length > 0 : invalid.some((f) => sec.fields.includes(f)));
                const active = sec.id === step;
                return (
                  <li key={sec.id} className="shrink-0">
                    <button
                      type="button"
                      onClick={() => setStep(sec.id)}
                      aria-current={active ? "step" : undefined}
                      className={cn(
                        "flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors",
                        active ? "bg-primary/10 text-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground",
                      )}
                    >
                      <span
                        className={cn(
                          "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[10px] tabular-nums",
                          hasError
                            ? "border-destructive text-destructive"
                            : pr.done
                              ? "border-primary bg-primary text-primary-foreground"
                              : active
                                ? "border-primary text-primary"
                                : "border-border",
                        )}
                      >
                        {hasError ? "!" : pr.done ? <Check className="h-3 w-3" /> : i + 1}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{sec.title}</span>
                        <span className="hidden text-[10px] text-muted-foreground sm:block">
                          {sec.id === "essentials" ? (pr.done ? "Complete" : "Required") : pr.filled ? `${pr.filled} of ${pr.total} filled` : "Optional"}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
            <div className="hidden px-3 pb-3 sm:block">
              <ReadinessBar operations={draft.operations} pricing={draft.pricing} />
            </div>
          </nav>

          <div className="min-h-0 overflow-y-auto px-5 py-4">
            <div className="mb-4">
              <h3 className="text-sm font-semibold">{SECTIONS[stepIndex]!.title}</h3>
              <p className="text-xs text-muted-foreground">{SECTIONS[stepIndex]!.blurb}</p>
            </div>

            {optionsQ.isError && (
              <p className="mb-3 text-xs text-destructive">Couldn't load the option lists. You can still type your own values.</p>
            )}

            {step === "essentials" && (
              <div className="space-y-5">
                <Group title="Who you spoke to">
                  <Field htmlFor="al-name" label="Contact name" required invalid={flag("Contact name")}>
                    <Input id="al-name" value={draft.full_name} onChange={(e) => set("full_name", e.target.value)} placeholder="Full name" className="h-9 text-sm" autoFocus />
                  </Field>
                  <Field htmlFor="al-phone" label="Mobile number" required invalid={flag("Mobile number")} hint="Calls and messages are matched to the lead by this number.">
                    <Input id="al-phone" type="tel" value={draft.phone} onChange={(e) => set("phone", e.target.value)} placeholder="Mobile number" className="h-9 text-sm" />
                  </Field>
                  <Field htmlFor="al-email" label="Email" invalid={flag("Email")}>
                    <Input id="al-email" type="email" value={draft.email} onChange={(e) => set("email", e.target.value)} placeholder="name@company.com" className="h-9 text-sm" />
                  </Field>
                  <Field htmlFor="al-company" label="Business name" required invalid={flag("Business name")}>
                    <Input id="al-company" value={draft.company_name} onChange={(e) => set("company_name", e.target.value)} placeholder="Business name" className="h-9 text-sm" />
                  </Field>
                  <Field htmlFor="al-industry" label="Industry" required invalid={flag("Industry")}>
                    <CreatableCombobox id="al-industry" noun="industry" options={options?.industries ?? []} value={draft.industry} onChange={(v) => set("industry", v)} placeholder="Choose or type" aria-invalid={flag("Industry")} />
                  </Field>
                </Group>
                <Group title="Where it came from">
                  <Field htmlFor="al-source" label="Lead source" required invalid={flag("Lead source")}>
                    <CreatableCombobox id="al-source" noun="lead source" options={options?.leadSources ?? []} value={draft.leadSource} onChange={(v) => set("leadSource", v)} placeholder="Choose or type" aria-invalid={flag("Lead source")} />
                  </Field>
                  <Field htmlFor="al-agent"
                    label="Sales agent"
                    required
                    invalid={flag("Sales agent")}
                    hint={draft.salesAgent && !draft.salesAgent.userId ? "Not a user here — the name is saved, the lead isn't assigned." : undefined}
                  >
                    <CreatableCombobox
                      id="al-agent"
                      noun="sales agent"
                      options={agentNames}
                      value={draft.salesAgent?.name ?? ""}
                      onChange={(name) =>
                        set("salesAgent", name ? (options?.salesAgents.find((a) => a.name === name) ?? { name, userId: null }) : null)
                      }
                      placeholder="Who's handling it?"
                      aria-invalid={flag("Sales agent")}
                    />
                  </Field>
                  <Field htmlFor="al-stage" label="Pipeline stage">
                    <Select value={draft.stage} onValueChange={(v) => set("stage", v as StartingStage)}>
                      <SelectTrigger id="al-stage" className="h-9 text-sm">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {STARTING_STAGES.map((x) => (
                          <SelectItem key={x} value={x}>
                            {stageLabel(x)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                </Group>
              </div>
            )}

            {step === "business" && (
              <div className="space-y-5">
                <Group title="Registration">
                  <Field htmlFor="al-structure" label="Business structure">
                    <CreatableCombobox id="al-structure" noun="structure" options={options?.businessStructures ?? []} value={draft.business.structure} onChange={(v) => setBiz("structure", v)} placeholder="Sole trader, limited…" />
                  </Field>
                  <Field htmlFor="al-compno" label="Company registration number">
                    <Input id="al-compno" value={draft.business.companyNumber} onChange={(e) => setBiz("companyNumber", e.target.value)} placeholder="If registered" className="h-9 text-sm" />
                  </Field>
                  <Field htmlFor="al-vat" label="VAT / tax registered?">
                    <YesNoSelect id="al-vat" value={draft.business.vatRegistered} onChange={(v) => setBiz("vatRegistered", v)} />
                  </Field>
                </Group>
                <Group title="Size">
                  <Field htmlFor="al-years" label="Years trading">
                    <Input id="al-years" inputMode="decimal" value={draft.business.yearsTrading} onChange={(e) => setBiz("yearsTrading", e.target.value)} placeholder="e.g. 8" className="h-9 text-sm" />
                  </Field>
                  <Field htmlFor="al-team" label="Team size">
                    <CreatableCombobox id="al-team" noun="team size" options={options?.teamSizes ?? []} value={draft.teamSize} onChange={(v) => set("teamSize", v)} placeholder="Choose or type" />
                  </Field>
                  <Field htmlFor="al-locations" label="Number of locations">
                    <Input id="al-locations" inputMode="numeric" value={draft.business.locations} onChange={(e) => setBiz("locations", e.target.value)} placeholder="e.g. 1" className="h-9 text-sm" />
                  </Field>
                </Group>
                <Group title="Where" single>
                  <Field htmlFor="al-bizaddr" label="Business address">
                    <Input id="al-bizaddr" value={draft.business.businessAddress} onChange={(e) => setBiz("businessAddress", e.target.value)} placeholder="Street, town, postcode" className="h-9 text-sm" />
                  </Field>
                  <Field htmlFor="al-area" label="Area they work in" hint="Towns, regions or postcodes they cover.">
                    <Input id="al-area" value={draft.area} onChange={(e) => set("area", e.target.value)} placeholder="e.g. Leeds and surrounding towns" className="h-9 text-sm" />
                  </Field>
                </Group>
              </div>
            )}

            {step === "services" && (
              <div className="space-y-5">
                <Group title="What they offer" single>
                  <ServicePriceRows value={draft.pricing.services} onChange={(services) => setPricing("services", services)} />
                </Group>
                <Group title="Pricing rules">
                  <Field htmlFor="al-pricenotes" label="Pricing notes">
                    <Input id="al-pricenotes" value={draft.pricing.notes} onChange={(e) => setPricing("notes", e.target.value)} placeholder="Free quotes, call-out fee…" className="h-9 text-sm" />
                  </Field>
                  <Field htmlFor="al-mayquote" label="Can their agent tell callers prices?" hint="If not, the agent says the team will quote.">
                    <YesNoSelect id="al-mayquote" value={draft.pricing.agentMayQuote} onChange={(v) => setPricing("agentMayQuote", v)} />
                  </Field>
                </Group>
              </div>
            )}

            {step === "calls" && (
              <div className="space-y-5">
                <Group title="Hours">
                  <Field htmlFor="al-hours" label="Opening hours">
                    <Input id="al-hours" value={draft.operations.openingHours} onChange={(e) => setOp("openingHours", e.target.value)} placeholder="e.g. Mon–Fri 8–5, Sat 9–1" className="h-9 text-sm" />
                  </Field>
                  <Field htmlFor="al-ooh" label="After hours, calls should…">
                    <CreatableCombobox id="al-ooh" noun="option" options={options?.outOfHours ?? []} value={draft.operations.outOfHours} onChange={(v) => setOp("outOfHours", v)} placeholder="Choose or type" />
                  </Field>
                </Group>
                <Group title="Their phones">
                  <Field htmlFor="al-bizphone" label="Main business number" hint="The number customers call today.">
                    <Input id="al-bizphone" type="tel" value={draft.operations.businessNumber} onChange={(e) => setOp("businessNumber", e.target.value)} placeholder="Business number" className="h-9 text-sm" />
                  </Field>
                  <Field htmlFor="al-phonesetup" label="Phone setup">
                    <CreatableCombobox id="al-phonesetup" noun="phone setup" options={options?.phoneSetups ?? []} value={draft.operations.phoneSetup} onChange={(v) => setOp("phoneSetup", v)} placeholder="Mobile, landline, VoIP…" />
                  </Field>
                  <Field htmlFor="al-forward" label="Can they forward calls to us?" hint="If not, they'll need a new number.">
                    <YesNoSelect id="al-forward" value={draft.operations.canForwardCalls} onChange={(v) => setOp("canForwardCalls", v)} />
                  </Field>
                  <Field htmlFor="al-answerer" label="Who answers calls now">
                    <CreatableCombobox id="al-answerer" noun="option" options={options?.callAnswerers ?? []} value={draft.operations.callAnswerer} onChange={(v) => setOp("callAnswerer", v)} placeholder="Choose or type" />
                  </Field>
                </Group>
                <Group title="Call volume">
                  <Field htmlFor="al-calls" label="Calls per week" invalid={flag("Calls per week")}>
                    <Input id="al-calls" inputMode="numeric" value={draft.operations.callsPerWeek} onChange={(e) => setOp("callsPerWeek", e.target.value)} placeholder="Roughly" className="h-9 text-sm" />
                  </Field>
                  <Field htmlFor="al-missed" label="Missed calls per week" invalid={flag("Missed calls per week")}>
                    <Input id="al-missed" inputMode="numeric" value={draft.operations.missedCallsPerWeek} onChange={(e) => setOp("missedCallsPerWeek", e.target.value)} placeholder="Roughly" className="h-9 text-sm" />
                  </Field>
                </Group>
                <Group title="Hand-offs">
                  <Field htmlFor="al-transfer" label="Number for urgent transfers">
                    <Input id="al-transfer" type="tel" value={draft.operations.transferNumber} onChange={(e) => setOp("transferNumber", e.target.value)} placeholder="Who takes urgent calls" className="h-9 text-sm" />
                  </Field>
                  <Field htmlFor="al-notify" label="Send new enquiries to">
                    <Input id="al-notify" value={draft.operations.enquiryContact} onChange={(e) => setOp("enquiryContact", e.target.value)} placeholder="Email or mobile" className="h-9 text-sm" />
                  </Field>
                </Group>
              </div>
            )}

            {step === "setup" && (
              <div className="space-y-5">
                <Group title="What they want" single>
                  <Field htmlFor="al-needs" label="What do they want it for?" hint="Pick all that apply, or type your own.">
                    <CreatableCombobox multiple id="al-needs" noun="need" options={options?.needs ?? []} value={draft.needs} onChange={(v) => set("needs", v)} placeholder="Choose or type" />
                  </Field>
                </Group>
                <Group title="Systems to connect" single>
                  <p className="-mt-1 text-[11px] text-muted-foreground">
                    {kinds.length ? "Tick each one, then pick the tool they use." : "No integration types yet — add one below."}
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
                            <CreatableCombobox multiple className="mt-2" noun={`${k.kind} tool`} options={k.tools} value={sel.tools} onChange={(tools) => setTools(k.kind, tools)} placeholder={`Which ${k.kind.toLowerCase()}?`} />
                          )}
                        </div>
                      );
                    })}
                  </div>
                  <div className="max-w-xs">
                    <CreatableCombobox noun="integration type" options={[]} value="" onChange={(kind) => kind && !picked(kind) && toggleKind(kind, true)} placeholder="+ Add another system" searchPlaceholder="Type a system, e.g. Stock control" />
                  </div>
                </Group>
                <Group title="For their agent">
                  <Field htmlFor="al-apptlen" label="Typical appointment length">
                    <Input id="al-apptlen" value={draft.operations.appointmentLength} onChange={(e) => setOp("appointmentLength", e.target.value)} placeholder="e.g. 30 minutes" className="h-9 text-sm" />
                  </Field>
                  <Field htmlFor="al-web" label="Website">
                    <Input id="al-web" value={draft.operations.website} onChange={(e) => setOp("website", e.target.value)} placeholder="https://" className="h-9 text-sm" />
                  </Field>
                  <Field htmlFor="al-gbp" label="Google Business Profile" hint="Services, hours and areas for the agent's knowledge.">
                    <Input id="al-gbp" value={draft.operations.googleProfile} onChange={(e) => setOp("googleProfile", e.target.value)} placeholder="Link to their profile" className="h-9 text-sm" />
                  </Field>
                </Group>
              </div>
            )}

            {step === "deal" && (
              <div className="space-y-5">
                <Group title="Your proposal">
                  <Field htmlFor="al-plan" label="Plan / package">
                    <CreatableCombobox id="al-plan" noun="plan" options={options?.plans ?? []} value={draft.proposal.plan} onChange={(v) => setProposal("plan", v)} placeholder="Choose or type" />
                  </Field>
                  <Field htmlFor="al-monthly" label="Monthly price">
                    <Input id="al-monthly" value={draft.proposal.monthlyPrice} onChange={(e) => setProposal("monthlyPrice", e.target.value)} placeholder="Amount and currency" className="h-9 text-sm" />
                  </Field>
                  <Field htmlFor="al-setup" label="Set-up fee">
                    <Input id="al-setup" value={draft.proposal.setupFee} onChange={(e) => setProposal("setupFee", e.target.value)} placeholder="Amount and currency" className="h-9 text-sm" />
                  </Field>
                  <Field htmlFor="al-contract" label="Contract length">
                    <Input id="al-contract" value={draft.proposal.contractLength} onChange={(e) => setProposal("contractLength", e.target.value)} placeholder="e.g. 12 months" className="h-9 text-sm" />
                  </Field>
                </Group>
                <Group title="Going live">
                  <Field htmlFor="al-dm" label="Talking to the decision maker?">
                    <YesNoSelect id="al-dm" value={draft.operations.decisionMaker} onChange={(v) => setOp("decisionMaker", v)} />
                  </Field>
                  <Field htmlFor="al-golive" label="Target go-live date" invalid={flag("Go-live date")}>
                    <Input id="al-golive" type="date" value={draft.operations.goLiveDate} onChange={(e) => setOp("goLiveDate", e.target.value)} className="h-9 text-sm" />
                  </Field>
                </Group>
                <Group title="Follow-up">
                  <Field htmlFor="al-next" label="Next step">
                    <Input id="al-next" value={draft.nextStep} onChange={(e) => set("nextStep", e.target.value)} placeholder="Send pricing, book a demo…" className="h-9 text-sm" />
                  </Field>
                  <Field htmlFor="al-date" label="Follow up on" invalid={flag("Follow-up date")}>
                    <Input id="al-date" type="date" value={draft.followUpDate} onChange={(e) => set("followUpDate", e.target.value)} className="h-9 text-sm" />
                  </Field>
                </Group>
                <Group title="Notes" single>
                  <Textarea id="al-notes" value={draft.notes} onChange={(e) => set("notes", e.target.value)} placeholder="Anything else worth knowing" rows={3} className="text-sm" />
                </Group>
                <div className="sm:hidden">
                  <ReadinessBar operations={draft.operations} pricing={draft.pricing} />
                </div>
              </div>
            )}

            {duplicate && (
              <div className="mt-5 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                <div className="space-y-2">
                  <p>
                    A lead with this {duplicate.matchedOn === "phone" ? "mobile number" : "email"} already exists:{" "}
                    <strong>{duplicate.name || duplicate.company || "Unnamed lead"}</strong>
                    {duplicate.name && duplicate.company ? ` (${duplicate.company})` : ""}.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button asChild size="sm" variant="outline" className="h-7 text-xs">
                      <Link to="/leads" search={{ id: duplicate.id }} onClick={() => onOpenChange(false)}>
                        Open existing lead
                      </Link>
                    </Button>
                    <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => trySubmit(true)} disabled={create.isPending}>
                      Add as a new lead anyway
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {options && <SalesIntakeListsDialog open={listsOpen} onOpenChange={setListsOpen} lists={options.lists} />}

        <DialogFooter className="flex-row items-center justify-between gap-2 border-t px-5 py-3 sm:justify-between">
          <div className="min-w-0 text-[11px] text-muted-foreground">
            {triedSubmit && (missing.length || invalid.length) ? (
              <span className="text-destructive">
                {missing.length ? `Still needed: ${missing.join(", ")}.` : `Check: ${invalid.join(", ")}.`}
              </span>
            ) : options ? (
              <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => setListsOpen(true)}>
                Edit dropdown lists
              </button>
            ) : null}
          </div>
          <div className="flex shrink-0 gap-2">
            {stepIndex > 0 && (
              <Button variant="ghost" size="sm" onClick={() => setStep(SECTIONS[stepIndex - 1]!.id)}>
                Back
              </Button>
            )}
            {stepIndex < SECTIONS.length - 1 && (
              <Button variant="outline" size="sm" onClick={() => setStep(SECTIONS[stepIndex + 1]!.id)}>
                Next: {SECTIONS[stepIndex + 1]!.title}
              </Button>
            )}
            <Button size="sm" onClick={() => trySubmit(false)} disabled={create.isPending}>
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

type SectionId = "essentials" | "business" | "services" | "calls" | "setup" | "deal";

/** The form's sections, in order. `fields` names the validation labels each one owns. */
const SECTIONS: Array<{ id: SectionId; title: string; blurb: string; fields: string[] }> = [
  { id: "essentials", title: "Essentials", blurb: "Who they are and where the lead came from. Enough to add the lead.", fields: [] },
  { id: "business", title: "Business", blurb: "How the business is registered and how big it is.", fields: [] },
  { id: "services", title: "Services & prices", blurb: "What they offer and charge, in their own words — this becomes their agent's knowledge.", fields: [] },
  { id: "calls", title: "Calls & hours", blurb: "How calls reach them today — what's needed to switch their agent on.", fields: ["Calls per week", "Missed calls per week"] },
  { id: "setup", title: "Needs & setup", blurb: "What they want the agent to do and the systems it connects to.", fields: [] },
  { id: "deal", title: "Deal & next steps", blurb: "What you're proposing, when they want to go live, and what happens next.", fields: ["Go-live date", "Follow-up date"] },
];

/** How much of each section is filled in. Essentials are "done" when every required field is. */
function sectionProgress(d: SalesLeadDraft): Record<SectionId, { filled: number; total: number; done: boolean }> {
  const has = (v: unknown) => (Array.isArray(v) ? v.length > 0 : typeof v === "string" ? v.trim() !== "" : Boolean(v));
  const count = (values: unknown[]) => {
    const filled = values.filter(has).length;
    return { filled, total: values.length, done: filled === values.length };
  };
  const o = d.operations;
  const b = d.business;
  const essentials = count([d.full_name, d.phone, d.email, d.company_name, d.industry, d.leadSource, d.salesAgent?.name]);
  return {
    essentials: { ...essentials, done: missingSalesLeadFields(d).length === 0 },
    business: count([b.structure, b.companyNumber, b.vatRegistered, b.yearsTrading, d.teamSize, b.locations, b.businessAddress, d.area]),
    services: count([d.pricing.services.filter((x) => x.service.trim()), d.pricing.notes, d.pricing.agentMayQuote]),
    calls: count([o.openingHours, o.outOfHours, o.businessNumber, o.phoneSetup, o.canForwardCalls, o.callAnswerer, o.callsPerWeek, o.missedCallsPerWeek, o.transferNumber, o.enquiryContact]),
    setup: count([d.needs, d.integrations, o.appointmentLength, o.website, o.googleProfile]),
    deal: count([d.proposal.plan, d.proposal.monthlyPrice, d.proposal.setupFee, d.proposal.contractLength, o.decisionMaker, o.goLiveDate, d.nextStep, d.followUpDate, d.notes]),
  };
}

function Group({ title, single, children }: { title: string; single?: boolean; children: React.ReactNode }) {
  return (
    <fieldset className="space-y-2.5">
      <legend className="mb-1.5 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">{title}</legend>
      <div className={cn("grid gap-3", !single && "sm:grid-cols-2")}>{children}</div>
    </fieldset>
  );
}

function Field({
  label,
  htmlFor,
  required,
  invalid,
  hint,
  children,
}: {
  label: string;
  /** The id of the control this label names. */
  htmlFor?: string;
  required?: boolean;
  invalid?: boolean;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={htmlFor} className={cn("text-xs", invalid && "text-destructive")}>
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

/** Editable rows of service · price · notes. A blank row is kept while typing and dropped on save. */
function ServicePriceRows({ value, onChange }: { value: ServicePrice[]; onChange: (v: ServicePrice[]) => void }) {
  const rows = value.length ? value : [];
  const update = (i: number, patch: Partial<ServicePrice>) => onChange(rows.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
  return (
    <div className="space-y-2">
      {rows.length === 0 && (
        <p className="rounded-md border border-dashed px-3 py-4 text-center text-xs text-muted-foreground">
          No services yet. Add each one with its price — e.g. "Boiler service · from 80 · per visit".
        </p>
      )}
      {rows.length > 0 && (
        <div className="hidden grid-cols-[1.4fr_1fr_1.4fr_2rem] gap-2 px-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground sm:grid">
          <span>Service</span>
          <span>Price</span>
          <span>Notes</span>
          <span />
        </div>
      )}
      {rows.map((r, i) => (
        <div key={i} className="grid grid-cols-1 gap-2 rounded-md border p-2 sm:grid-cols-[1.4fr_1fr_1.4fr_2rem] sm:items-center sm:border-0 sm:p-0">
          <Input aria-label={`Service ${i + 1}`} value={r.service} onChange={(e) => update(i, { service: e.target.value })} placeholder="e.g. Boiler service" className="h-9 text-sm" autoFocus={i === rows.length - 1 && !r.service} />
          <Input aria-label={`Price ${i + 1}`} value={r.price} onChange={(e) => update(i, { price: e.target.value })} placeholder="e.g. from 80" className="h-9 text-sm" />
          <Input aria-label={`Notes ${i + 1}`} value={r.notes} onChange={(e) => update(i, { notes: e.target.value })} placeholder="e.g. per hour, plus parts" className="h-9 text-sm" />
          <Button type="button" variant="ghost" size="sm" className="h-9 w-8 justify-self-end p-0 text-muted-foreground" onClick={() => onChange(rows.filter((_, idx) => idx !== i))} aria-label={`Remove service ${i + 1}`}>
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      ))}
      <Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={() => onChange([...rows, { service: "", price: "", notes: "" }])}>
        <Plus className="mr-1 h-3.5 w-3.5" />
        Add a service
      </Button>
    </div>
  );
}
