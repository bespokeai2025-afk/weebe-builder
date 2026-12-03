import { describe, expect, it } from "vitest";

import {
  campaignEnded,
  campaignTimezone,
  decideEnrollment,
  enrollmentDay,
  inSendWindow,
  localClock,
  nextStep,
  reminderDue,
  sentToday,
} from "@/lib/hexmail/campaign-schedule.shared";

const at = (iso: string) => new Date(iso);

describe("campaign clock", () => {
  it("reads the date and time in the campaign's timezone", () => {
    // 23:30 UTC on 3 Dec is already 4 Dec in Kolkata (UTC+5:30).
    expect(localClock(at("2026-12-03T23:30:00Z"), "Asia/Kolkata")).toEqual({ date: "2026-12-04", minutes: 5 * 60 });
    expect(localClock(at("2026-12-03T23:30:00Z"), "Europe/London")).toEqual({ date: "2026-12-03", minutes: 23 * 60 + 30 });
  });

  it("falls back to UTC for a missing or made-up timezone", () => {
    expect(campaignTimezone({})).toBe("UTC");
    expect(campaignTimezone({ timezone: "Mars/Olympus" })).toBe("UTC");
    expect(campaignTimezone({ timezone: "Europe/London" })).toBe("Europe/London");
  });
});

describe("send window", () => {
  const cfg = { timezone: "Europe/London", start_date: "2026-12-01", end_date: "2026-12-10", execution_time: "09:30" };

  it("opens at the send time on days inside the dates", () => {
    expect(inSendWindow(cfg, at("2026-12-03T09:29:00Z"))).toBe(false);
    expect(inSendWindow(cfg, at("2026-12-03T09:30:00Z"))).toBe(true);
    expect(inSendWindow(cfg, at("2026-11-30T12:00:00Z"))).toBe(false);
    expect(inSendWindow(cfg, at("2026-12-11T12:00:00Z"))).toBe(false);
  });

  it("is always open with no dates or send time", () => {
    expect(inSendWindow({}, at("2026-12-03T00:01:00Z"))).toBe(true);
  });

  it("knows when the campaign has ended", () => {
    expect(campaignEnded(cfg, at("2026-12-10T22:00:00Z"))).toBe(false);
    expect(campaignEnded(cfg, at("2026-12-11T00:01:00Z"))).toBe(true);
    expect(campaignEnded({}, at("2030-01-01T00:00:00Z"))).toBe(false);
  });
});

describe("sequence days", () => {
  it("counts the enrolment day as day 1, by calendar day in the campaign's timezone", () => {
    const cfg = { timezone: "Europe/London" };
    expect(enrollmentDay("2026-12-03T22:00:00Z", at("2026-12-03T23:00:00Z"), cfg)).toBe(1);
    expect(enrollmentDay("2026-12-03T22:00:00Z", at("2026-12-04T00:30:00Z"), cfg)).toBe(2);
    expect(enrollmentDay("2026-12-01T09:00:00Z", at("2026-12-08T09:00:00Z"), cfg)).toBe(8);
  });

  it("finds the next step at or after the current day", () => {
    const steps = [{ day_number: 7, actions: [] }, { day_number: 1, actions: [] }, { day_number: 3, actions: [] }];
    expect(nextStep(steps, 1)?.day_number).toBe(1);
    expect(nextStep(steps, 2)?.day_number).toBe(3);
    expect(nextStep(steps, 8)).toBeNull();
  });

  it("sends one step per day at most", () => {
    expect(sentToday("2026-12-03T08:00:00Z", at("2026-12-03T20:00:00Z"), {})).toBe(true);
    expect(sentToday("2026-12-02T23:59:00Z", at("2026-12-03T00:01:00Z"), {})).toBe(false);
    expect(sentToday(null, at("2026-12-03T00:01:00Z"), {})).toBe(false);
  });
});

describe("what an enrollment does now", () => {
  const steps = [
    { day_number: 1, actions: [{ type: "email", template_id: "t1" }] },
    { day_number: 3, actions: [{ type: "email", template_id: "t3" }, { type: "sms", template_id: "s3" }] },
  ];
  const base = { steps, config: {}, enrolledAt: "2026-12-01T10:00:00Z", leadStatus: "interested" };

  it("sends day 1 on the day they are enrolled", () => {
    expect(decideEnrollment({ ...base, currentDay: 1, lastExecuted: null, now: at("2026-12-01T10:05:00Z") })).toEqual({
      kind: "send", templateIds: ["t1"], unsupported: [], nextDay: 2, last: false,
    });
  });

  it("waits for day 3, then sends its email and reports the step it cannot send", () => {
    const after1 = { ...base, currentDay: 2, lastExecuted: "2026-12-01T10:05:00Z" };
    expect(decideEnrollment({ ...after1, now: at("2026-12-02T10:00:00Z") })).toMatchObject({ kind: "wait" });
    expect(decideEnrollment({ ...after1, now: at("2026-12-03T10:00:00Z") })).toEqual({
      kind: "send", templateIds: ["t3"], unsupported: ["sms"], nextDay: 4, last: true,
    });
  });

  it("finishes once every step is sent", () => {
    expect(decideEnrollment({ ...base, currentDay: 4, lastExecuted: "2026-12-03T10:00:00Z", now: at("2026-12-09T10:00:00Z") }))
      .toMatchObject({ kind: "finish" });
  });

  it("catches up a day at a time after the job was down", () => {
    const late = { ...base, enrolledAt: "2026-11-20T10:00:00Z", currentDay: 2, lastExecuted: "2026-12-05T09:00:00Z" };
    expect(decideEnrollment({ ...late, now: at("2026-12-05T18:00:00Z") })).toMatchObject({ kind: "wait", reason: "already sent today" });
    expect(decideEnrollment({ ...late, now: at("2026-12-06T09:00:00Z") })).toMatchObject({ kind: "send", templateIds: ["t3"] });
  });
});

describe("reminder campaigns (the form)", () => {
  const cfg = { template_id: "rem", target_statuses: ["callback_requested"], frequency: "custom_interval" as const, interval_days: 2 };
  const base = { steps: [], config: cfg, enrolledAt: "2026-12-01T10:00:00Z", currentDay: 1 };

  it("sends straight away, then every N days", () => {
    expect(decideEnrollment({ ...base, lastExecuted: null, leadStatus: "callback_requested", now: at("2026-12-01T10:00:00Z") }))
      .toMatchObject({ kind: "send", templateIds: ["rem"], last: false });
    expect(reminderDue("2026-12-01T10:00:00Z", at("2026-12-02T10:00:00Z"), cfg)).toBe(false);
    expect(reminderDue("2026-12-01T10:00:00Z", at("2026-12-03T10:00:00Z"), cfg)).toBe(true);
    expect(reminderDue("2026-12-01T10:00:00Z", at("2026-12-02T10:00:00Z"), { ...cfg, frequency: "daily" })).toBe(true);
  });

  it("stops once the lead leaves the chosen statuses", () => {
    expect(decideEnrollment({ ...base, lastExecuted: null, leadStatus: "qualified", now: at("2026-12-01T10:00:00Z") }))
      .toMatchObject({ kind: "finish" });
  });

  it("waits when no template was chosen", () => {
    expect(decideEnrollment({ ...base, config: { ...cfg, template_id: null }, lastExecuted: null, leadStatus: "callback_requested", now: at("2026-12-01T10:00:00Z") }))
      .toMatchObject({ kind: "wait" });
  });
});
