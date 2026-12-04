/**
 * Pipeline stages and how a lead's stored fields map to one — shared by the board, the conversion
 * figures and the interaction history so they always agree.
 */
import { readListingStage } from "@/lib/whatsapp/campaign-leads.shared";

export type PipelineStage =
  | "lead"
  | "qualified"
  | "contact_made"
  | "second_call"
  | "bookings"
  | "sale_done"
  | "documentation"
  | "follow_up"
  | "dont_call";

/**
 * Board columns, in order. `funnel` stages are the path a lead moves along; the others are
 * where it is parked (Follow Up) or lost (Don't Call), and are reported beside the funnel.
 */
export const PIPELINE_STAGES: {
  id: PipelineStage;
  label: string;
  color: string;
  funnel: boolean;
}[] = [
  { id: "lead",          label: "Leads",        color: "bg-blue-500",   funnel: true },
  { id: "qualified",     label: "Qualified",    color: "bg-violet-500", funnel: true },
  { id: "contact_made",  label: "Contact Made", color: "bg-orange-500", funnel: true },
  { id: "second_call",   label: "Second Call",  color: "bg-yellow-500", funnel: true },
  { id: "bookings",      label: "Bookings",     color: "bg-sky-500",    funnel: true },
  { id: "sale_done",     label: "Sale Done",    color: "bg-green-500",  funnel: true },
  { id: "documentation", label: "Documents",    color: "bg-teal-500",   funnel: true },
  { id: "follow_up",     label: "Follow Up",    color: "bg-indigo-500", funnel: false },
  { id: "dont_call",     label: "Don't Call",   color: "bg-red-500",    funnel: false },
];

// All real lead_status enum values → pipeline stage
export const STATUS_TO_STAGE: Record<string, PipelineStage> = {
  need_to_call:  "lead",
  calling:       "lead",
  interested:    "lead",
  not_connected: "lead",
  qualified:     "qualified",
  completed:     "sale_done",
  not_interested:"dont_call",
  do_not_call:   "dont_call",
};

// Pipeline stage → lead status written back to DB
export const STAGE_TO_STATUS: Record<PipelineStage, string> = {
  lead:          "need_to_call",
  qualified:     "qualified",
  contact_made:  "calling",
  second_call:   "interested",
  bookings:      "interested",
  sale_done:     "completed",
  documentation: "qualified",
  follow_up:     "interested",
  dont_call:     "do_not_call",
};

const STAGE_IDS = new Set<string>(PIPELINE_STAGES.map((s) => s.id));

export function isPipelineStage(value: unknown): value is PipelineStage {
  return typeof value === "string" && STAGE_IDS.has(value);
}

/**
 * The column a lead is in: a converted WhatsApp listing is a sale; otherwise its pipeline stage,
 * else what its status implies, else Leads.
 */
export function effectiveStage(input: {
  pipeline_stage?: string | null;
  status?: string | null;
  listing_stage?: string | null;
}): PipelineStage {
  const ps = isPipelineStage(input.pipeline_stage) ? input.pipeline_stage : null;
  const listing = readListingStage(
    input.listing_stage ? { listing_stage: input.listing_stage } : null,
    input.pipeline_stage ?? null,
  );
  if (listing === "converted") return "sale_done";
  return ps ?? STATUS_TO_STAGE[String(input.status ?? "")] ?? "lead";
}

export function stageLabel(stage: string | null | undefined): string {
  return PIPELINE_STAGES.find((s) => s.id === stage)?.label ?? (stage ? stage.replace(/_/g, " ") : "—");
}
