import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  ArrowRightLeft,
  CalendarCheck,
  ExternalLink,
  Loader2,
  Mail,
  MessageCircle,
  PhoneIncoming,
  PhoneOutgoing,
  Sparkles,
  StickyNote,
  UserRound,
} from "lucide-react";

import { cn } from "@/lib/utils";
import {
  getLeadInteractionHistory,
  type Interaction,
  type InteractionKind,
} from "@/lib/pipeline/pipeline-insights.functions";

const FILTERS: Array<{ id: "all" | InteractionKind; label: string }> = [
  { id: "all", label: "All" },
  { id: "call", label: "Calls" },
  { id: "email", label: "Email" },
  { id: "whatsapp", label: "WhatsApp" },
  { id: "note", label: "Notes" },
  { id: "stage", label: "Stage moves" },
];

function iconFor(i: Interaction) {
  switch (i.kind) {
    case "call":
      return i.direction === "inbound" ? PhoneIncoming : PhoneOutgoing;
    case "email":
      return Mail;
    case "whatsapp":
      return MessageCircle;
    case "note":
      return StickyNote;
    case "booking":
      return CalendarCheck;
    case "stage":
      return ArrowRightLeft;
    case "assignment":
      return UserRound;
    default:
      return Sparkles;
  }
}

const TONE: Record<InteractionKind, string> = {
  call: "text-sky-600 dark:text-sky-400 bg-sky-500/10",
  email: "text-violet-600 dark:text-violet-400 bg-violet-500/10",
  whatsapp: "text-emerald-600 dark:text-emerald-400 bg-emerald-500/10",
  note: "text-amber-600 dark:text-amber-400 bg-amber-500/10",
  booking: "text-teal-600 dark:text-teal-400 bg-teal-500/10",
  stage: "text-indigo-600 dark:text-indigo-400 bg-indigo-500/10",
  assignment: "text-muted-foreground bg-muted",
  created: "text-muted-foreground bg-muted",
};

function when(iso: string): string {
  const d = new Date(iso);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    ...(sameYear ? {} : { year: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
}

/** Everything that has happened with a lead, newest first. */
export function LeadInteractionHistory({ leadId, phone }: { leadId: string; phone: string | null }) {
  const fetchHistory = useServerFn(getLeadInteractionHistory);
  const [filter, setFilter] = useState<"all" | InteractionKind>("all");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const q = useQuery({
    queryKey: ["lead-interactions", leadId],
    queryFn: () => fetchHistory({ data: { leadId, phone } }),
    refetchOnWindowFocus: false,
    throwOnError: false,
  });
  const items = q.data ?? [];
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const i of items) m.set(i.kind, (m.get(i.kind) ?? 0) + 1);
    return m;
  }, [items]);
  const shown = filter === "all" ? items : items.filter((i) => i.kind === filter);

  if (q.isLoading) {
    return (
      <div className="flex items-center gap-2 py-3 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading history…
      </div>
    );
  }
  if (q.isError) {
    return <p className="py-2 text-xs text-destructive">Couldn't load history: {(q.error as Error)?.message}</p>;
  }
  if (items.length === 0) {
    return <p className="py-2 text-xs text-muted-foreground/60">No interactions recorded yet.</p>;
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-1" role="group" aria-label="Filter history">
        {FILTERS.filter((f) => f.id === "all" || counts.has(f.id)).map((f) => (
          <button
            key={f.id}
            type="button"
            onClick={() => setFilter(f.id)}
            aria-pressed={filter === f.id}
            className={cn(
              "rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors",
              filter === f.id
                ? "border-primary/40 bg-primary/10 text-foreground"
                : "border-border text-muted-foreground hover:text-foreground",
            )}
          >
            {f.label}
            <span className="ml-1 tabular-nums opacity-70">{f.id === "all" ? items.length : counts.get(f.id)}</span>
          </button>
        ))}
      </div>

      <ol className="relative space-y-3 border-l border-border pl-4 dark:border-white/[0.08]">
        {shown.map((i) => {
          const Icon = iconFor(i);
          const long = (i.detail?.length ?? 0) > 180;
          const open = expanded.has(i.id);
          return (
            <li key={i.id} className="relative">
              <span
                className={cn(
                  "absolute -left-[25px] top-0 flex h-[18px] w-[18px] items-center justify-center rounded-full ring-2 ring-background",
                  TONE[i.kind],
                )}
              >
                <Icon className="h-2.5 w-2.5" />
              </span>
              <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                <p className="text-xs font-medium text-foreground">{i.title}</p>
                <time dateTime={i.at} className="text-[10px] text-muted-foreground tabular-nums">
                  {when(i.at)}
                </time>
              </div>
              {i.detail && (
                <p className={cn("mt-0.5 whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground", long && !open && "line-clamp-3")}>
                  {i.detail}
                </p>
              )}
              <div className="mt-0.5 flex flex-wrap items-center gap-2">
                {long && (
                  <button
                    type="button"
                    className="text-[10px] font-medium text-primary hover:underline"
                    onClick={() =>
                      setExpanded((prev) => {
                        const next = new Set(prev);
                        if (next.has(i.id)) next.delete(i.id);
                        else next.add(i.id);
                        return next;
                      })
                    }
                  >
                    {open ? "Show less" : "Show more"}
                  </button>
                )}
                {i.status && i.kind !== "stage" && (
                  <span className={cn("text-[10px]", /fail|error|bounce/i.test(i.status) ? "text-destructive" : "text-muted-foreground/80")}>
                    {i.status}
                  </span>
                )}
                {i.link && (
                  <a
                    href={i.link}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-0.5 text-[10px] font-medium text-primary hover:underline"
                  >
                    {i.kind === "call" ? "Recording" : "Open"} <ExternalLink className="h-2.5 w-2.5" />
                  </a>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
