import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { ArrowRight, Loader2, Info } from "lucide-react";

import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { getPipelineConversion } from "@/lib/pipeline/pipeline-insights.functions";
import { PIPELINE_STAGES } from "@/lib/pipeline/pipeline-stages.shared";

const PERIODS: Array<{ label: string; days: number | null }> = [
  { label: "30 days", days: 30 },
  { label: "90 days", days: 90 },
  { label: "12 months", days: 365 },
  { label: "All time", days: null },
];

const pct = (v: number | null) => (v === null ? "—" : `${Math.round(v * 100)}%`);
const colorOf = (id: string) => PIPELINE_STAGES.find((s) => s.id === id)?.color ?? "bg-muted-foreground";

function rateTone(v: number | null): string {
  if (v === null) return "text-muted-foreground";
  if (v >= 0.5) return "text-emerald-600 dark:text-emerald-400";
  if (v >= 0.25) return "text-amber-600 dark:text-amber-400";
  return "text-red-600 dark:text-red-400";
}

function days(v: number | null): string | null {
  if (v === null) return null;
  if (v < 1) return `${Math.max(1, Math.round(v * 24))}h`;
  return `${v % 1 === 0 ? v : v.toFixed(1)}d`;
}

/** Conversion between pipeline stages, for leads created in the chosen period. */
export function StageConversionPanel() {
  const [period, setPeriod] = useState<number | null>(90);
  const fetchConversion = useServerFn(getPipelineConversion);
  const q = useQuery({
    queryKey: ["pipeline-conversion", period],
    queryFn: () => fetchConversion({ data: { days: period } }),
    refetchOnWindowFocus: false,
    throwOnError: false,
  });
  const c = q.data;

  return (
    <section className="border-b bg-muted/10 px-6 py-3" aria-label="Stage conversion">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Stage conversion</h2>
          {c && (
            <span className="text-xs text-muted-foreground">
              {c.total} lead{c.total === 1 ? "" : "s"} · {pct(c.overall)} reached Sale Done
            </span>
          )}
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <button type="button" aria-label="How conversion is counted" className="text-muted-foreground hover:text-foreground">
                  <Info className="h-3.5 w-3.5" />
                </button>
              </TooltipTrigger>
              <TooltipContent className="max-w-xs text-xs leading-relaxed">
                Leads created in the period. Each stage counts leads that reached it or went further; the
                percentage is how many of those went on to the next stage. Time is the median from first
                reaching a stage to moving past it, from recorded stage history.
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
        <div className="flex rounded-md border bg-background p-0.5" role="group" aria-label="Period">
          {PERIODS.map((p) => (
            <button
              key={p.label}
              type="button"
              onClick={() => setPeriod(p.days)}
              aria-pressed={period === p.days}
              className={cn(
                "rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                period === p.days ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      {q.isLoading ? (
        <div className="flex h-16 items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Working out conversion…
        </div>
      ) : q.isError || !c ? (
        <p className="text-xs text-destructive">Couldn't load conversion: {(q.error as Error)?.message ?? "unknown error"}</p>
      ) : c.total === 0 ? (
        <p className="py-3 text-xs text-muted-foreground">No leads were created in this period.</p>
      ) : (
        <div className="overflow-x-auto pb-1">
          <div className="flex min-w-max items-stretch gap-1">
            {c.stages.map((s, i) => (
              <div key={s.stage} className="flex items-stretch gap-1">
                <div className="w-[118px] rounded-md border bg-background px-2.5 py-2">
                  <div className="flex items-center gap-1.5">
                    <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", colorOf(s.stage))} />
                    <span className="truncate text-[11px] font-medium text-foreground">{s.label}</span>
                  </div>
                  <p className="mt-1 text-lg font-semibold tabular-nums leading-none text-foreground">{s.reached}</p>
                  <p className="mt-1 text-[10px] text-muted-foreground tabular-nums">
                    {s.current} here now{s.lostHere > 0 ? ` · ${s.lostHere} lost` : ""}
                  </p>
                </div>
                {i < c.stages.length - 1 && (
                  <div className="flex w-14 flex-col items-center justify-center" title={`${s.label} → ${c.stages[i + 1]!.label}`}>
                    <span className={cn("text-xs font-semibold tabular-nums", rateTone(s.toNext))}>{pct(s.toNext)}</span>
                    <ArrowRight className="h-3.5 w-3.5 text-muted-foreground/60" />
                    {days(s.medianDaysToNext) && (
                      <span className="text-[10px] text-muted-foreground tabular-nums">~{days(s.medianDaysToNext)}</span>
                    )}
                  </div>
                )}
              </div>
            ))}
            <div className="ml-3 flex items-stretch gap-1 border-l pl-3">
              {c.side.map((s) => (
                <div key={s.stage} className="w-[104px] rounded-md border border-dashed bg-background px-2.5 py-2">
                  <div className="flex items-center gap-1.5">
                    <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", colorOf(s.stage))} />
                    <span className="truncate text-[11px] font-medium text-foreground">{s.label}</span>
                  </div>
                  <p className="mt-1 text-lg font-semibold tabular-nums leading-none text-foreground">{s.current}</p>
                  <p className="mt-1 text-[10px] text-muted-foreground tabular-nums">{pct(s.share)} of leads</p>
                </div>
              ))}
            </div>
          </div>
          {!c.hasHistory && (
            <p className="mt-2 text-[10px] text-muted-foreground">
              Time between stages appears once stage moves are being recorded.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
