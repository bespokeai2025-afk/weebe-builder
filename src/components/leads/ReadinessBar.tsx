/** How close a client is to a live agent, from the operations captured on their lead. */
import { cleanOperations, deploymentReadiness, type BusinessOperations } from "@/lib/leads/sales-intake.shared";

export function ReadinessBar({ operations }: { operations: BusinessOperations }) {
  const { ready, missing } = deploymentReadiness(cleanOperations(operations));
  const total = ready.length + missing.length;
  return (
    <div className="space-y-1.5 rounded-md border bg-muted/30 p-2.5">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium">Ready to deploy</span>
        <span className="tabular-nums text-muted-foreground">
          {ready.length} of {total}
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={ready.length}>
        <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${(ready.length / total) * 100}%` }} />
      </div>
      {missing.length > 0 && <p className="text-[11px] text-muted-foreground">Still needed: {missing.join(", ")}.</p>}
    </div>
  );
}
