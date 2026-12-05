/**
 * Edit the workspace's Add Lead dropdown lists. One entry per line; integrations as
 * "Kind: tool, tool". Values typed on leads are still offered on top of these.
 */
import { useEffect, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { saveSalesIntakeLists } from "@/lib/leads/sales-intake.functions";
import { cleanIntegrations, cleanList, type SalesIntakeLists } from "@/lib/leads/sales-intake.shared";

type Texts = Record<
  | "industries"
  | "leadSources"
  | "teamSizes"
  | "needs"
  | "integrationKinds"
  | "outOfHours"
  | "phoneSetups"
  | "callAnswerers"
  | "businessStructures"
  | "plans",
  string
>;

const toTexts = (l: SalesIntakeLists): Texts => ({
  industries: l.industries.join("\n"),
  leadSources: l.leadSources.join("\n"),
  teamSizes: l.teamSizes.join("\n"),
  needs: l.needs.join("\n"),
  integrationKinds: l.integrationKinds.map((k) => (k.tools.length ? `${k.kind}: ${k.tools.join(", ")}` : k.kind)).join("\n"),
  outOfHours: l.outOfHours.join("\n"),
  phoneSetups: l.phoneSetups.join("\n"),
  callAnswerers: l.callAnswerers.join("\n"),
  businessStructures: l.businessStructures.join("\n"),
  plans: l.plans.join("\n"),
});

const lines = (t: string) => cleanList(t.split("\n"));

export function parseIntegrationLines(text: string) {
  return cleanIntegrations(
    text.split("\n").map((line) => {
      const i = line.indexOf(":");
      return i < 0
        ? { kind: line, tools: [] }
        : { kind: line.slice(0, i), tools: line.slice(i + 1).split(",") };
    }),
  );
}

const FIELDS: Array<{ key: keyof Texts; label: string; hint: string }> = [
  { key: "industries", label: "Industries", hint: "One per line." },
  { key: "leadSources", label: "Lead sources", hint: "One per line, e.g. Referral." },
  { key: "teamSizes", label: "Team sizes", hint: "One per line, in the order to show them." },
  { key: "needs", label: "What clients need", hint: "One per line." },
  { key: "integrationKinds", label: "Integrations", hint: "One type per line, with its tools after a colon: Calendar: Google Calendar, Outlook" },
  { key: "phoneSetups", label: "Phone setups", hint: "One per line, e.g. Mobile, Landline, VoIP system." },
  { key: "callAnswerers", label: "Who answers calls now", hint: "One per line, e.g. Owner, Office staff, Voicemail." },
  { key: "outOfHours", label: "Out-of-hours handling", hint: "One per line, e.g. Take a message, Emergency call-outs." },
  { key: "businessStructures", label: "Business structures", hint: "One per line, e.g. Sole trader, Partnership, Limited company." },
  { key: "plans", label: "Your plans / packages", hint: "One per line — what you sell, e.g. Starter, Growth." },
];

export function SalesIntakeListsDialog({
  open,
  onOpenChange,
  lists,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lists: SalesIntakeLists;
}) {
  const qc = useQueryClient();
  const saveFn = useServerFn(saveSalesIntakeLists);
  const [texts, setTexts] = useState<Texts>(() => toTexts(lists));
  useEffect(() => {
    if (open) setTexts(toTexts(lists));
  }, [open, lists]);

  const save = useMutation({
    mutationFn: () =>
      saveFn({
        data: {
          industries: lines(texts.industries),
          leadSources: lines(texts.leadSources),
          teamSizes: lines(texts.teamSizes),
          needs: lines(texts.needs),
          integrationKinds: parseIntegrationLines(texts.integrationKinds),
          outOfHours: lines(texts.outOfHours),
          phoneSetups: lines(texts.phoneSetups),
          callAnswerers: lines(texts.callAnswerers),
          businessStructures: lines(texts.businessStructures),
          plans: lines(texts.plans),
        },
      }),
    onSuccess: () => {
      toast.success("Lists saved");
      qc.invalidateQueries({ queryKey: ["sales-intake-options"] });
      onOpenChange(false);
    },
    onError: (e: Error) => toast.error("Could not save the lists", { description: e.message }),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Add Lead lists</DialogTitle>
          <DialogDescription>
            The options your team picks from when adding a lead. Anything typed on a lead is offered too, even if it isn't
            listed here.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          {FIELDS.map((f) => (
            <div key={f.key} className="space-y-1">
              <Label htmlFor={`sil-${f.key}`} className="text-xs">
                {f.label}
              </Label>
              <Textarea
                id={`sil-${f.key}`}
                value={texts[f.key]}
                onChange={(e) => setTexts((t) => ({ ...t, [f.key]: e.target.value }))}
                rows={f.key === "integrationKinds" ? 6 : 4}
                className="font-mono text-xs"
              />
              <p className="text-[10px] text-muted-foreground">{f.hint}</p>
            </div>
          ))}
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={save.isPending}>
            Cancel
          </Button>
          <Button size="sm" onClick={() => save.mutate()} disabled={save.isPending}>
            {save.isPending && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
            Save lists
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
