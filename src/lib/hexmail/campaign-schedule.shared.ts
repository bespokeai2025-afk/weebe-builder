/**
 * When a HexMail follow-up campaign sends what, to whom — the rules, with no database.
 *
 * Two kinds of campaign share one runner (`campaign-runner.server.ts`):
 *  - Sequences (the visual builder): numbered days, each with actions. Day 1 is the day the lead
 *    was enrolled, in the campaign's timezone; day N goes out on the (N-1)th day after that.
 *  - Reminders (the form): one email template, repeated every day or every N days, to leads in
 *    the chosen statuses, until the lead leaves those statuses or the end date passes.
 *
 * Both respect the campaign's start/end dates and its send time, and never send one lead more
 * than one step per local day, so a backlog (the job was down) goes out a day at a time rather
 * than all at once.
 */

export interface ScheduleConfig {
  timezone?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  execution_time?: string | null;
  frequency?: "daily" | "custom_interval" | null;
  interval_days?: number | null;
  target_statuses?: string[] | null;
  template_id?: string | null;
}

export interface ScheduleStep {
  day_number: number;
  actions: Array<{ type: string; template_id: string | null }>;
}

/** The campaign's timezone, or UTC when it is missing or not a real zone. */
export function campaignTimezone(config: ScheduleConfig): string {
  const tz = (config.timezone ?? "").trim();
  if (!tz) return "UTC";
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

/** The local calendar date ("YYYY-MM-DD") and minutes past midnight at `at` in `tz`. */
export function localClock(at: Date, tz: string): { date: string; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

/** Whole calendar days from `from` to `to` (both "YYYY-MM-DD"). */
export function daysBetween(from: string, to: string): number {
  const a = Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10));
  const b = Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10));
  return Math.round((b - a) / 86_400_000);
}

function sendMinutes(executionTime: string | null | undefined): number | null {
  const m = /^(\d{1,2}):(\d{2})/.exec((executionTime ?? "").trim());
  if (!m) return null;
  return Math.min(23, Number(m[1])) * 60 + Math.min(59, Number(m[2]));
}

function isoDate(value: string | null | undefined): string | null {
  const v = (value ?? "").trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}

/** Past the campaign's end date: nothing more goes out, and its enrollments are finished. */
export function campaignEnded(config: ScheduleConfig, now: Date): boolean {
  const end = isoDate(config.end_date);
  if (!end) return false;
  return localClock(now, campaignTimezone(config)).date > end;
}

/** Inside the campaign's dates, and at or after its send time today. */
export function inSendWindow(config: ScheduleConfig, now: Date): boolean {
  const { date, minutes } = localClock(now, campaignTimezone(config));
  const start = isoDate(config.start_date);
  const end = isoDate(config.end_date);
  if (start && date < start) return false;
  if (end && date > end) return false;
  const at = sendMinutes(config.execution_time);
  return at === null || minutes >= at;
}

/** Something already went to this lead today (campaign timezone). */
export function sentToday(lastExecuted: string | null | undefined, now: Date, config: ScheduleConfig): boolean {
  if (!lastExecuted) return false;
  const tz = campaignTimezone(config);
  return localClock(new Date(lastExecuted), tz).date === localClock(now, tz).date;
}

/** Which day of the sequence today is for this enrollment: 1 on the day they were enrolled. */
export function enrollmentDay(enrolledAt: string, now: Date, config: ScheduleConfig): number {
  const tz = campaignTimezone(config);
  return daysBetween(localClock(new Date(enrolledAt), tz).date, localClock(now, tz).date) + 1;
}

/** The first step still to send: the lowest day at or after `currentDay`. */
export function nextStep<T extends ScheduleStep>(steps: readonly T[], currentDay: number): T | null {
  let best: T | null = null;
  for (const s of steps) {
    if (s.day_number >= currentDay && (!best || s.day_number < best.day_number)) best = s;
  }
  return best;
}

/** Days between reminders: 1 for daily, else the campaign's interval (at least 1). */
export function reminderIntervalDays(config: ScheduleConfig): number {
  if (config.frequency !== "custom_interval") return 1;
  const n = Math.floor(Number(config.interval_days ?? 1));
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

/** A reminder is due: never sent, or the interval has passed since the last one. */
export function reminderDue(lastExecuted: string | null | undefined, now: Date, config: ScheduleConfig): boolean {
  if (!lastExecuted) return true;
  const tz = campaignTimezone(config);
  return (
    daysBetween(localClock(new Date(lastExecuted), tz).date, localClock(now, tz).date) >=
    reminderIntervalDays(config)
  );
}

/** Statuses that enrol leads automatically (empty: only leads enrolled by hand). */
export function audienceStatuses(config: ScheduleConfig): string[] {
  return (config.target_statuses ?? []).map((s) => String(s).trim()).filter(Boolean);
}

export type EnrollmentDecision =
  | { kind: "wait"; reason: string }
  | { kind: "finish"; reason: string }
  | { kind: "send"; templateIds: string[]; unsupported: string[]; nextDay: number; last: boolean };

/**
 * What to do with one active enrollment right now. The caller has already checked the campaign is
 * inside its send window and the lead can be emailed.
 */
export function decideEnrollment(input: {
  steps: readonly ScheduleStep[];
  config: ScheduleConfig;
  enrolledAt: string;
  currentDay: number;
  lastExecuted: string | null;
  leadStatus: string | null;
  now: Date;
}): EnrollmentDecision {
  const { steps, config, now } = input;
  const audience = audienceStatuses(config);

  if (steps.length === 0) {
    // Reminder campaign.
    const templateId = (config.template_id ?? "").trim();
    if (!templateId) return { kind: "wait", reason: "no email template chosen" };
    // Reached the goal: the lead has moved out of the statuses being chased.
    if (audience.length > 0 && !audience.includes(String(input.leadStatus ?? ""))) {
      return { kind: "finish", reason: "lead is no longer in the campaign's statuses" };
    }
    if (sentToday(input.lastExecuted, now, config)) return { kind: "wait", reason: "already sent today" };
    if (!reminderDue(input.lastExecuted, now, config)) return { kind: "wait", reason: "interval not reached" };
    return { kind: "send", templateIds: [templateId], unsupported: [], nextDay: input.currentDay + 1, last: false };
  }

  const step = nextStep(steps, input.currentDay);
  if (!step) return { kind: "finish", reason: "every step has been sent" };
  if (sentToday(input.lastExecuted, now, config)) return { kind: "wait", reason: "already sent today" };
  if (enrollmentDay(input.enrolledAt, now, config) < step.day_number) {
    return { kind: "wait", reason: `day ${step.day_number} not reached` };
  }
  const templateIds: string[] = [];
  const unsupported: string[] = [];
  for (const a of step.actions) {
    if (a.type === "email" && a.template_id) templateIds.push(a.template_id);
    else unsupported.push(a.type);
  }
  return {
    kind: "send",
    templateIds,
    unsupported,
    nextDay: step.day_number + 1,
    last: nextStep(steps, step.day_number + 1) === null,
  };
}
