/**
 * Conversion between pipeline stages.
 *
 * A lead "reached" a funnel stage if it is there now, has been further along, or the stage history
 * shows it there at any point. So a lead booked straight from Qualified counts as having passed
 * Contact Made and Second Call — the usual cumulative funnel, where each figure reads "reached this
 * stage or further". Conversion from one stage to the next is the share of leads that reached it
 * and went on to reach the next.
 *
 * Time to the next stage needs the history (lead_stage_events): the first time a lead reached a
 * stage, to the first time it reached any later one. Without history those figures are null.
 */
import { PIPELINE_STAGES, type PipelineStage } from "./pipeline-stages.shared";

export interface ConversionLead {
  id: string;
  stage: PipelineStage;
  createdAt: string | null;
}

export interface StageVisit {
  leadId: string;
  stage: PipelineStage;
  at: string;
}

export interface StageConversion {
  stage: PipelineStage;
  label: string;
  /** Leads that reached this stage or further. */
  reached: number;
  /** Leads in this stage right now. */
  current: number;
  /** Share (0–1) of those that went on to the next funnel stage; null for the last stage or none reached. */
  toNext: number | null;
  /** Median days from first reaching this stage to first reaching a later one; null without history. */
  medianDaysToNext: number | null;
  /** Leads now in Don't Call whose furthest stage was this one. */
  lostHere: number;
}

export interface PipelineConversion {
  total: number;
  stages: StageConversion[];
  /** Leads parked in Follow Up / lost in Don't Call now, with the share of all leads. */
  side: Array<{ stage: PipelineStage; label: string; current: number; share: number }>;
  /** Leads that reached Sale Done (or further), over all leads — the board's closed-deal rate. */
  overall: number | null;
  /** True when time-to-next figures come from recorded stage history. */
  hasHistory: boolean;
}

const FUNNEL = PIPELINE_STAGES.filter((s) => s.funnel);
const FUNNEL_INDEX = new Map(FUNNEL.map((s, i) => [s.id, i] as const));
const SIDE = PIPELINE_STAGES.filter((s) => !s.funnel);

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function computePipelineConversion(leads: ConversionLead[], visits: StageVisit[] = []): PipelineConversion {
  const visitsByLead = new Map<string, StageVisit[]>();
  for (const v of visits) {
    const list = visitsByLead.get(v.leadId);
    if (list) list.push(v);
    else visitsByLead.set(v.leadId, [v]);
  }

  const reachedCount = new Array(FUNNEL.length).fill(0) as number[];
  const lostAt = new Array(FUNNEL.length).fill(0) as number[];
  const daysToNext: number[][] = FUNNEL.map(() => []);
  const currentCount = new Map<PipelineStage, number>();

  for (const lead of leads) {
    currentCount.set(lead.stage, (currentCount.get(lead.stage) ?? 0) + 1);
    const own = (visitsByLead.get(lead.id) ?? []).slice().sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

    // First time this lead reached each funnel position (history first, then where it is now).
    const firstAt = new Array<number | null>(FUNNEL.length).fill(null);
    let furthest = 0; // every lead starts as a lead
    for (const v of own) {
      const i = FUNNEL_INDEX.get(v.stage);
      if (i === undefined) continue;
      furthest = Math.max(furthest, i);
      const t = Date.parse(v.at);
      if (Number.isFinite(t) && firstAt[i] === null) firstAt[i] = t;
    }
    const now = FUNNEL_INDEX.get(lead.stage);
    if (now !== undefined) furthest = Math.max(furthest, now);

    for (let i = 0; i <= furthest; i++) reachedCount[i]!++;
    if (lead.stage === "dont_call") lostAt[furthest]!++;

    // Time from first reaching stage i to first reaching anything after it.
    for (let i = 0; i < FUNNEL.length - 1; i++) {
      const from = firstAt[i];
      if (from === null) continue;
      let next: number | null = null;
      for (let j = i + 1; j < FUNNEL.length; j++) {
        const t = firstAt[j];
        if (t !== null && t >= from && (next === null || t < next)) next = t;
      }
      if (next !== null) daysToNext[i]!.push((next - from) / 86_400_000);
    }
  }

  const stages: StageConversion[] = FUNNEL.map((s, i) => {
    const reached = reachedCount[i]!;
    const nextReached = i + 1 < FUNNEL.length ? reachedCount[i + 1]! : null;
    const m = median(daysToNext[i]!);
    return {
      stage: s.id,
      label: s.label,
      reached,
      current: currentCount.get(s.id) ?? 0,
      toNext: nextReached === null || reached === 0 ? null : nextReached / reached,
      medianDaysToNext: m === null ? null : Math.round(m * 10) / 10,
      lostHere: lostAt[i]!,
    };
  });

  const total = leads.length;
  return {
    total,
    stages,
    side: SIDE.map((s) => {
      const current = currentCount.get(s.id) ?? 0;
      return { stage: s.id, label: s.label, current, share: total ? current / total : 0 };
    }),
    overall: total ? reachedCount[FUNNEL_INDEX.get("sale_done") ?? FUNNEL.length - 1]! / total : null,
    hasHistory: visits.length > 0,
  };
}
