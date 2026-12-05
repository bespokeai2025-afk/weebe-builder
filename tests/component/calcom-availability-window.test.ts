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

import { bookingPhone, bookingPhoneCandidates, isCalcomPhoneRejection, isCalcomPhoneRequired } from "@/lib/voice/graph/calcom-tools.shared";
import { parseEquationGroup, evaluateEquationGroup } from "@/lib/voice/graph/equations.shared";

describe("the phone sent to Cal.com", () => {
  it("is sent in full international form when it can be", () => {
    expect(bookingPhone("+44 7700 900123")).toBe("+447700900123");
    expect(bookingPhone("0044 7700 900123")).toBe("+447700900123");
    expect(bookingPhone("07700 900123")).toBe("+447700900123");
    expect(bookingPhone("09964 919000", "91")).toBe("+919964919000");
  });

  it("reads bare digits with the agent's calling code, or as already international when they start with it", () => {
    expect(bookingPhone("9964919000", "91")).toBe("+919964919000");
    expect(bookingPhone("919964919000", "91")).toBe("+919964919000");
    expect(bookingPhone("447700900123")).toBe("+447700900123");
    expect(bookingPhone("7700900123")).toBe("+447700900123");
  });

  it("keeps the other reading of bare digits, for when Cal.com rejects the first", () => {
    // Said "91 99649 19000" to an agent set to the UK: +44 first, then as already international.
    expect(bookingPhoneCandidates("91 9964 919 000", "44")).toEqual(["+44919964919000", "+919964919000"]);
    expect(bookingPhoneCandidates("919964919000", "91")).toEqual(["+919964919000", "+91919964919000"]);
    // A trunk 0 or a + leaves only one reading.
    expect(bookingPhoneCandidates("07700 900123", "44")).toEqual(["+447700900123"]);
    expect(bookingPhoneCandidates("+91 99649 19000", "44")).toEqual(["+919964919000"]);
  });

  it("is left off when it isn't a number at all", () => {
    expect(bookingPhone("call me")).toBeUndefined();
    expect(bookingPhone("+12")).toBeUndefined();
    expect(bookingPhone("")).toBeUndefined();
  });

  it("tells a required phone apart from an invalid optional one", () => {
    expect(
      isCalcomPhoneRequired('Missing attendee phone number - it is required by the event type. Pass it as "attendee.phoneNumber"'),
    ).toBe(true);
    expect(isCalcomPhoneRequired("responses - {smsReminderNumber}invalid_number")).toBe(false);
  });

  it("recognises Cal.com refusing a booking over the phone field", () => {
    expect(isCalcomPhoneRejection('Cal.com /bookings 400: {"message":"responses - {smsReminderNumber}invalid_number, "}')).toBe(true);
    expect(isCalcomPhoneRejection("Cal.com /bookings 400: start time is not available")).toBe(false);
  });

  it("keeps the number in the booking notes either way", () => {
    expect(bookingNotes("Repairs", "12 High St, LS6 2AB", "9964919000")).toBe("Address: 12 High St, LS6 2AB\nPhone: 9964919000\nRepairs");
  });
});

describe("routing after a booking", () => {
  it('reads {{booking_id}} == "" as "not set", so a failed booking goes to the call back', () => {
    const notSet = parseEquationGroup({ prompt: '{{booking_id}} == ""' });
    expect(notSet?.equations[0]?.operator).toBe("not_exists");
    expect(evaluateEquationGroup(notSet, {})).toBe(true);
    expect(evaluateEquationGroup(notSet, { booking_id: "bk_1" })).toBe(false);
    expect(parseEquationGroup({ prompt: '{{booking_id}} != ""' })?.equations[0]?.operator).toBe("exists");
  });
});
