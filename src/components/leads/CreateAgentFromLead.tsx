/**
 * "Create agent from this lead": copy a template agent (or a simple receptionist), fill its business
 * details from the lead, and add a knowledge document of the client's services, prices and hours.
 */
import { useMemo, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { listMyAgents } from "@/lib/agents/agents.functions";
import { createAgentFromLead } from "@/lib/leads/lead-agent.functions";
import { agentDefaultsFromLead, agentMayQuotePrices, knowledgeDocFromLead } from "@/lib/leads/lead-agent.shared";
import type { SalesIntake } from "@/lib/leads/sales-intake.shared";
import { useOpenAgentInBuilder } from "@/components/agents/useOpenAgentInBuilder";

const NO_TEMPLATE = "__simple__";

export function CreateAgentFromLead({
  leadId,
  companyName,
  intake,
  createdAgentId,
}: {
  leadId: string;
  companyName: string;
  intake: SalesIntake;
  createdAgentId?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [replaceExisting, setReplaceExisting] = useState(false);
  const { open: openInBuilder, loadingId } = useOpenAgentInBuilder();

  if (createdAgentId && !open) {
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/30 p-2.5 text-xs">
        <Bot className="h-4 w-4 text-primary" />
        <span className="flex-1">An agent has been created from this lead.</span>
        <Button size="sm" className="h-7 text-xs" onClick={() => openInBuilder(createdAgentId)} disabled={loadingId === createdAgentId}>
          {loadingId === createdAgentId && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
          Open agent
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 text-xs"
          onClick={() => {
            setReplaceExisting(true);
            setOpen(true);
          }}
        >
          Create another
        </Button>
      </div>
    );
  }

  return (
    <>
      <Button size="sm" variant="outline" className="h-8 w-full text-xs" onClick={() => setOpen(true)}>
        <Bot className="mr-1.5 h-3.5 w-3.5" />
        Create agent from this lead
      </Button>
      <CreateAgentDialog
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) setReplaceExisting(false);
        }}
        leadId={leadId}
        companyName={companyName}
        intake={intake}
        replaceExisting={replaceExisting}
        onOpenAgent={openInBuilder}
        openingId={loadingId}
      />
    </>
  );
}

function CreateAgentDialog({
  open,
  onOpenChange,
  leadId,
  companyName,
  intake,
  replaceExisting,
  onOpenAgent,
  openingId,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  leadId: string;
  companyName: string;
  intake: SalesIntake;
  replaceExisting: boolean;
  onOpenAgent: (id: string) => void;
  openingId: string | null;
}) {
  const qc = useQueryClient();
  const listFn = useServerFn(listMyAgents);
  const createFn = useServerFn(createAgentFromLead);
  const agentsQ = useQuery({ queryKey: ["my-agents"], queryFn: () => listFn(), enabled: open, throwOnError: false });
  const agents = agentsQ.data ?? [];
  const [template, setTemplate] = useState<string>("");
  // Default to the most recently edited agent (the list comes newest first).
  const chosen = template || agents[0]?.id || NO_TEMPLATE;

  const details = useMemo(() => agentDefaultsFromLead({ companyName, intake }), [companyName, intake]);
  const doc = useMemo(() => knowledgeDocFromLead({ companyName, intake }), [companyName, intake]);
  const quote = agentMayQuotePrices(intake);
  const [created, setCreated] = useState<{ id: string; name: string } | null>(null);

  const create = useMutation({
    mutationFn: () =>
      createFn({ data: { leadId, templateAgentId: chosen === NO_TEMPLATE ? null : chosen, replaceExisting } }),
    onSuccess: (res) => {
      setCreated({ id: res.agentId, name: res.name });
      if (res.status === "exists") toast.info("This lead already has an agent", { description: res.name });
      else toast.success("Agent created", { description: res.name });
      qc.invalidateQueries({ queryKey: ["pipeline-leads"] });
      qc.invalidateQueries({ queryKey: ["my-agents"] });
    },
    onError: (e: Error) => toast.error("Could not create the agent", { description: e.message }),
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) setCreated(null);
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Create an agent for {companyName || "this client"}</DialogTitle>
          <DialogDescription>
            Starts from one of your agents and fills in this client's details. You can change anything in the builder
            afterwards.
          </DialogDescription>
        </DialogHeader>

        {created ? (
          <div className="space-y-3 text-sm">
            <p>
              <strong>{created.name}</strong> is ready. Open it to check the details and test it.
            </p>
          </div>
        ) : (
          <div className="space-y-4 text-xs">
            <div className="space-y-1">
              <Label htmlFor="ca-template" className="text-xs">
                Start from
              </Label>
              <Select value={chosen} onValueChange={setTemplate}>
                <SelectTrigger id="ca-template" className="h-9 text-sm">
                  <SelectValue placeholder={agentsQ.isLoading ? "Loading your agents…" : "Choose an agent"} />
                </SelectTrigger>
                <SelectContent>
                  {agents.map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {a.name}
                    </SelectItem>
                  ))}
                  <SelectItem value={NO_TEMPLATE}>A simple receptionist (no template)</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-[11px] text-muted-foreground">
                Its call flow, voice and settings are copied. The original isn't changed.
              </p>
            </div>

            <div className="space-y-1.5">
              <p className="font-medium">Business details filled in</p>
              {details.length ? (
                <ul className="space-y-0.5 rounded-md border bg-muted/30 p-2 font-mono text-[11px]">
                  {details.map((d) => (
                    <li key={d.name} className="break-words">
                      {`{{${d.name}}}`} = <span className="font-sans">{d.value}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-muted-foreground">None captured on this lead yet.</p>
              )}
            </div>

            <div className="space-y-1.5">
              <p className="font-medium">Knowledge document added</p>
              {doc ? (
                <p className="text-muted-foreground">
                  <span className="text-foreground">{doc.name}</span> — {intake.pricing.services.length} service
                  {intake.pricing.services.length === 1 ? "" : "s"},{" "}
                  {quote
                    ? "with prices (the client said the agent may quote them)."
                    : "without prices — the agent will say the team will quote. Set “Can their agent tell callers prices?” to Yes on the lead to include them."}
                </p>
              ) : (
                <p className="text-muted-foreground">
                  Nothing to add yet — no services, hours or address on this lead. The agent will start without this
                  client's details.
                </p>
              )}
            </div>
          </div>
        )}

        <DialogFooter>
          {created ? (
            <>
              <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                Close
              </Button>
              <Button size="sm" onClick={() => onOpenAgent(created.id)} disabled={openingId === created.id}>
                {openingId === created.id && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
                Open in builder
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={create.isPending}>
                Cancel
              </Button>
              <Button size="sm" onClick={() => create.mutate()} disabled={create.isPending || agentsQ.isLoading}>
                {create.isPending && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
                Create agent
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
