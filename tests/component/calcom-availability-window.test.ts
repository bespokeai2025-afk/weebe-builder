import { describe, expect, it } from "vitest";

import { availabilityWindow, bookingNotes, nearestSlotWindow, todayInTimezone } from "@/lib/voice/graph/calcom-tools.shared";

const TODAY = "2026-12-04";

describe("which days the diary check searches", () => {
  it("uses the day asked for, a week by default", () => {
    expect(availabilityWindow("2026-12-08", "2026-12-08", TODAY)).toEqual({ start: "2026-12-08", end: "2026-12-08" });
    expect(availabilityWindow("2026-12-08", undefined, TODAY)).toEqual({ start: "2026-12-08", end: "2026-12-14" });
  });

  it("never searches the past — a made-up date from the model becomes today", () => {
    expect(availabilityWindow("2024-06-10", "2024-06-17", TODAY)).toEqual({ start: TODAY, end: "2026-12-10" });
    expect(availabilityWindow("", "", TODAY)).toEqual({ start: TODAY, end: "2026-12-10" });
    expect(availabilityWindow("next Tuesday", null, TODAY)).toEqual({ start: TODAY, end: "2026-12-10" });
  });

  it("keeps the end after the start and within a month", () => {
    expect(availabilityWindow("2026-12-10", "2026-12-01", TODAY).end).toBe("2026-12-16");
    expect(availabilityWindow("2026-12-10", "2027-06-01", TODAY).end).toBe("2027-01-10");
    expect(availabilityWindow("2026-12-10T09:00:00Z", "2026-12-11T17:00:00Z", TODAY)).toEqual({ start: "2026-12-10", end: "2026-12-11" });
  });

  it("falls back to the next two weeks when the day asked for is full", () => {
    expect(nearestSlotWindow(TODAY)).toEqual({ start: TODAY, end: "2026-12-18" });
  });

  it("works out today in the caller's timezone", () => {
    // 23:30 UTC on 4 Dec is already 5 Dec in India, still 4 Dec in London.
    const late = new Date("2026-12-04T23:30:00Z");
    expect(todayInTimezone("Europe/London", late)).toBe("2026-12-04");
    expect(todayInTimezone("Asia/Kolkata", late)).toBe("2026-12-05");
  });
});

describe("booking notes", () => {
  it("put the site address first, so the team sees where to go", () => {
    expect(bookingNotes("Carpentry repairs, 3 rooms", "12 High Street, Leeds, LS6 2AB")).toBe(
      "Address: 12 High Street, Leeds, LS6 2AB\nCarpentry repairs, 3 rooms",
    );
    expect(bookingNotes("", "")).toBeUndefined();
    expect(bookingNotes("Job", undefined)).toBe("Job");
  });
});
