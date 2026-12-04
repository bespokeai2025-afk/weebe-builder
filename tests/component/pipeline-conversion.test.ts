import { describe, expect, it } from "vitest";

import { computePipelineConversion } from "@/lib/pipeline/pipeline-conversion.shared";
import { effectiveStage, PIPELINE_STAGES } from "@/lib/pipeline/pipeline-stages.shared";

const lead = (id: string, stage: Parameters<typeof computePipelineConversion>[0][number]["stage"]) => ({ id, stage, createdAt: "2026-11-01T00:00:00Z" });
const byStage = (c: ReturnType<typeof computePipelineConversion>) => Object.fromEntries(c.stages.map((s) => [s.stage, s]));

describe("which column a lead is in", () => {
  it("uses the pipeline stage, then the status, then Leads", () => {
    expect(effectiveStage({ pipeline_stage: "bookings", status: "qualified" })).toBe("bookings");
    expect(effectiveStage({ pipeline_stage: null, status: "qualified" })).toBe("qualified");
    expect(effectiveStage({ pipeline_stage: null, status: "do_not_call" })).toBe("dont_call");
    expect(effectiveStage({})).toBe("lead");
  });

  it("counts a converted WhatsApp listing as a sale", () => {
    expect(effectiveStage({ pipeline_stage: null, status: "interested", listing_stage: "converted" })).toBe("sale_done");
  });

  it("keeps the funnel and the parked/lost columns apart", () => {
    expect(PIPELINE_STAGES.filter((s) => !s.funnel).map((s) => s.id)).toEqual(["follow_up", "dont_call"]);
  });
});

describe("conversion between stages", () => {
  it("counts each stage as reached-or-further, and converts stage to stage", () => {
    const c = computePipelineConversion([
      lead("a", "lead"),
      lead("b", "lead"),
      lead("c", "qualified"),
      lead("d", "bookings"),
      lead("e", "sale_done"),
    ]);
    const s = byStage(c);
    expect(s.lead!.reached).toBe(5);
    expect(s.qualified!.reached).toBe(3);
    expect(s.bookings!.reached).toBe(2); // booked straight from Qualified still passes the stages between
    expect(s.sale_done!.reached).toBe(1);
    expect(s.lead!.toNext).toBeCloseTo(3 / 5);
    expect(s.qualified!.toNext).toBeCloseTo(2 / 3);
    expect(s.documentation!.toNext).toBeNull();
    expect(c.overall).toBeCloseTo(1 / 5);
    expect(s.qualified!.current).toBe(1);
  });

  it("uses the history: a lead now in Follow Up or Don't Call still counts where it got to", () => {
    const c = computePipelineConversion(
      [lead("a", "dont_call"), lead("b", "follow_up"), lead("c", "lead")],
      [
        { leadId: "a", stage: "lead", at: "2026-11-01T00:00:00Z" },
        { leadId: "a", stage: "qualified", at: "2026-11-02T00:00:00Z" },
        { leadId: "a", stage: "dont_call", at: "2026-11-05T00:00:00Z" },
        { leadId: "b", stage: "lead", at: "2026-11-01T00:00:00Z" },
        { leadId: "b", stage: "contact_made", at: "2026-11-04T00:00:00Z" },
        { leadId: "b", stage: "follow_up", at: "2026-11-06T00:00:00Z" },
      ],
    );
    const s = byStage(c);
    expect(s.qualified!.reached).toBe(2);
    expect(s.contact_made!.reached).toBe(1);
    expect(s.qualified!.lostHere).toBe(1); // a dropped out after Qualified
    expect(c.side.find((x) => x.stage === "follow_up")).toMatchObject({ current: 1 });
    expect(c.hasHistory).toBe(true);
  });

  it("gives the median time from reaching a stage to moving past it", () => {
    const c = computePipelineConversion(
      [lead("a", "qualified"), lead("b", "qualified"), lead("c", "qualified")],
      [
        { leadId: "a", stage: "lead", at: "2026-11-01T00:00:00Z" },
        { leadId: "a", stage: "qualified", at: "2026-11-02T00:00:00Z" },
        { leadId: "b", stage: "lead", at: "2026-11-01T00:00:00Z" },
        { leadId: "b", stage: "qualified", at: "2026-11-04T00:00:00Z" },
        { leadId: "c", stage: "lead", at: "2026-11-01T00:00:00Z" },
        { leadId: "c", stage: "qualified", at: "2026-11-08T00:00:00Z" },
      ],
    );
    expect(byStage(c).lead!.medianDaysToNext).toBe(3);
    expect(byStage(c).qualified!.medianDaysToNext).toBeNull();
  });

  it("is empty-safe", () => {
    const c = computePipelineConversion([]);
    expect(c.total).toBe(0);
    expect(c.overall).toBeNull();
    expect(c.stages.every((s) => s.reached === 0 && s.toNext === null)).toBe(true);
  });
});
