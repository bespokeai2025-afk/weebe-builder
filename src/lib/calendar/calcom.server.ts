/**
 * Cal.com v2 REST helper. Server-only.
 *
 * Auth: `Authorization: Bearer cal_live_…` on every request.
 * Docs: https://cal.com/docs/api-reference
 */

const CAL_BASE = "https://api.cal.com/v2";

/**
 * `cal-api-version` per endpoint, as Cal.com's v2 reference gives them (checked 2026-12-03).
 * Without the header an endpoint falls back to an older version: slots answered in the old shape,
 * bookings and cancellations on a 2024 contract. Each can be overridden by env
 * (CALCOM_API_VERSION_SLOTS, _EVENT_TYPES, _BOOKINGS) if Cal.com moves again.
 */
export const CALCOM_API_VERSIONS = {
  slots: process.env.CALCOM_API_VERSION_SLOTS || "2024-09-04",
  eventTypes: process.env.CALCOM_API_VERSION_EVENT_TYPES || "2026-06-12",
  bookings: process.env.CALCOM_API_VERSION_BOOKINGS || "2026-02-25",
} as const;

export interface CalcomEventType {
  id: number;
  title: string;
  slug: string;
  length: number;
}

export interface CalcomCalendarEntry {
  externalId: string;
  name: string;
  email?: string;
  primary?: boolean;
  readOnly?: boolean;
  credentialId?: number;
  integration?: string;
}

export interface CalcomSlot {
  time: string; // ISO start
}

export async function calFetch<T = unknown>(
  apiKey: string,
  path: string,
  init?: {
    method?: string;
    body?: unknown;
    query?: Record<string, string | number | undefined>;
    apiVersion?: string;
  },
): Promise<T> {
  const url = new URL(`${CAL_BASE}${path}`);
  if (init?.query) {
    for (const [k, v] of Object.entries(init.query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  };
  if (init?.apiVersion) headers["cal-api-version"] = init.apiVersion;
  const res = await fetch(url.toString(), {
    method: init?.method ?? "GET",
    headers,
    body: init?.body ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* keep text */
  }
  if (!res.ok) {
    const msg =
      typeof parsed === "object" && parsed && "message" in parsed
        ? String((parsed as { message: unknown }).message)
        : text || res.statusText;
    throw new Error(`Cal.com ${path} ${res.status}: ${msg}`);
  }
  // v2 wraps in { status, data }
  if (parsed && typeof parsed === "object" && "data" in parsed) {
    return (parsed as { data: T }).data;
  }
  return parsed as T;
}

type RawEventType = Partial<CalcomEventType> & { id: number; lengthInMinutes?: number };

export async function listEventTypes(apiKey: string): Promise<CalcomEventType[]> {
  const data = await calFetch<
    { eventTypeGroups?: Array<{ eventTypes: RawEventType[] }> } | RawEventType[]
  >(apiKey, "/event-types", { apiVersion: CALCOM_API_VERSIONS.eventTypes });
  const raw = Array.isArray(data)
    ? data
    : ((data as { eventTypeGroups?: Array<{ eventTypes: RawEventType[] }> }).eventTypeGroups ?? []).flatMap(
        (g) => g.eventTypes ?? [],
      );
  // Current versions name the duration `lengthInMinutes`; older ones `length`.
  return raw.map((e) => ({
    id: e.id,
    title: e.title ?? "",
    slug: e.slug ?? "",
    length: Number(e.lengthInMinutes ?? e.length ?? 0),
  }));
}

export async function listCalendars(apiKey: string): Promise<CalcomCalendarEntry[]> {
  // v2 endpoint: GET /calendars -> { connectedCalendars: [{ calendars: [...] }], ... }
  const data = await calFetch<{
    connectedCalendars?: Array<{
      integration?: { slug?: string };
      credentialId?: number;
      calendars?: Array<{
        externalId: string;
        name: string;
        email?: string;
        primary?: boolean;
        readOnly?: boolean;
      }>;
    }>;
  }>(apiKey, "/calendars");
  const out: CalcomCalendarEntry[] = [];
  for (const conn of data.connectedCalendars ?? []) {
    for (const cal of conn.calendars ?? []) {
      out.push({
        externalId: cal.externalId,
        name: cal.name,
        email: cal.email,
        primary: cal.primary,
        readOnly: cal.readOnly,
        credentialId: conn.credentialId,
        integration: conn.integration?.slug ?? "google_calendar",
      });
    }
  }
  return out;
}

/**
 * Open slots for an event type. `startTime` / `endTime` are ISO dates or date-times; a bare date
 * means the start / end of that day.
 *
 * GET /v2/slots (version 2024-09-04) answers `{ "<date>": [{ start }] }`. The old
 * /v2/slots/available answered `{ slots: { "<date>": [{ time }] } }`; both shapes are read.
 */
export async function getAvailableSlots(
  apiKey: string,
  params: { eventTypeId: number; startTime: string; endTime: string; timeZone?: string },
): Promise<CalcomSlot[]> {
  const data = await calFetch<Record<string, unknown>>(apiKey, "/slots", {
    apiVersion: CALCOM_API_VERSIONS.slots,
    query: {
      eventTypeId: params.eventTypeId,
      start: params.startTime,
      end: params.endTime,
      timeZone: params.timeZone,
    },
  });
  return parseSlots(data);
}

/** Slot start times from either response shape, in order. */
export function parseSlots(data: unknown): CalcomSlot[] {
  if (!data || typeof data !== "object") return [];
  const byDay = (data as { slots?: unknown }).slots && typeof (data as { slots?: unknown }).slots === "object"
    ? ((data as { slots: Record<string, unknown> }).slots)
    : (data as Record<string, unknown>);
  const slots: CalcomSlot[] = [];
  for (const day of Object.values(byDay)) {
    if (!Array.isArray(day)) continue;
    for (const s of day) {
      const time =
        typeof s === "string"
          ? s
          : s && typeof s === "object"
            ? String((s as { start?: unknown; time?: unknown }).start ?? (s as { time?: unknown }).time ?? "")
            : "";
      if (time) slots.push({ time });
    }
  }
  return slots;
}

export interface CalcomBookingResult {
  id: number;
  uid: string;
  startTime: string;
  endTime: string;
  meetingUrl?: string;
}

export async function createBooking(
  apiKey: string,
  body: {
    eventTypeId: number;
    start: string;
    name: string;
    email: string;
    phone?: string;
    timeZone: string;
    notes?: string;
    language?: string;
  },
): Promise<CalcomBookingResult> {
  const data = await calFetch<Record<string, unknown>>(apiKey, "/bookings", {
    method: "POST",
    apiVersion: CALCOM_API_VERSIONS.bookings,
    body: {
      eventTypeId: body.eventTypeId,
      start: body.start,
      attendee: {
        name: body.name,
        email: body.email,
        timeZone: body.timeZone,
        language: body.language ?? "en",
        ...(body.phone ? { phoneNumber: body.phone } : {}),
      },
      ...(body.notes ? { bookingFieldsResponses: { notes: body.notes } } : {}),
      metadata: {},
    },
  });
  return normalizeBooking(data);
}

function normalizeBooking(d: Record<string, unknown>): CalcomBookingResult {
  // Current versions put the video link in `location`; `meetingUrl` is deprecated.
  const location = typeof d.location === "string" && /^https?:\/\//.test(d.location) ? d.location : undefined;
  const meetingUrl =
    location ??
    (d.meetingUrl as string | undefined) ??
    (d.videoCallData as { url?: string } | undefined)?.url ??
    ((d.references as Array<{ meetingUrl?: string }> | undefined) ?? []).find((r) => r.meetingUrl)
      ?.meetingUrl ??
    undefined;
  return {
    id: Number(d.id ?? 0),
    uid: String(d.uid ?? ""),
    startTime: String(d.start ?? d.startTime ?? ""),
    endTime: String(d.end ?? d.endTime ?? ""),
    meetingUrl,
  };
}

/**
 * Fetch the Cal.com account owner's timezone from their profile.
 * Returns null if the API call fails or no timezone is set.
 */
export async function getCalcomUserTimezone(apiKey: string): Promise<string | null> {
  try {
    const data = await calFetch<{ timeZone?: string; timezone?: string }>(apiKey, "/me");
    const tz = data?.timeZone ?? data?.timezone ?? null;
    return tz && tz.length > 0 ? tz : null;
  } catch {
    return null;
  }
}

export async function cancelBooking(
  apiKey: string,
  bookingUid: string,
  reason?: string,
): Promise<void> {
  await calFetch(apiKey, `/bookings/${bookingUid}/cancel`, {
    method: "POST",
    apiVersion: CALCOM_API_VERSIONS.bookings,
    body: { cancellationReason: reason ?? "Cancelled via voice agent" },
  });
}

export async function rescheduleBooking(
  apiKey: string,
  bookingUid: string,
  newStart: string,
  reason?: string,
): Promise<CalcomBookingResult> {
  const data = await calFetch<Record<string, unknown>>(
    apiKey,
    `/bookings/${bookingUid}/reschedule`,
    {
      method: "POST",
      apiVersion: CALCOM_API_VERSIONS.bookings,
      body: {
        start: newStart,
        reschedulingReason: reason ?? "Rescheduled via voice agent",
      },
    },
  );
  return normalizeBooking(data);
}
