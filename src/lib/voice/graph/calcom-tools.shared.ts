/**
 * Cal.com booking tools for WEBEE Native calls.
 *
 * The builder's Cal.com presets ("Check Calendar Availability", "Book on the Calendar") store the
 * key, event type and timezone on the function node. A Retell deploy turns them into Retell's own
 * Cal.com tools (`retell.functions.ts`), but the flow a WEBEE Native call runs never carried them:
 * the tool reached the call as a plain "custom" tool, the engine could not tell it was a booking,
 * and the step failed — while the builder's Test button, which builds the tool itself, passed.
 *
 * Same fallbacks as the Retell deploy: the node's own value, then the agent's booking settings,
 * then the workspace's Cal.com connection (Settings → Calendar).
 *
 * Relative imports only — reachable from vite.config.ts.
 */

/** Builder preset id (the function node's `tool_id`) → the tool type the call engine runs. */
export const CALCOM_TOOL_TYPES: Record<string, "check_availability_cal" | "book_appointment_cal"> = {
  check_availability: "check_availability_cal",
  book_appointment: "book_appointment_cal",
};

/**
 * What the call engine pulls out of the conversation for each Cal.com step. Builder function nodes
 * carry no argument list (only imported Retell flows do), and with none the engine passes no
 * arguments: availability searched a default week, and booking always failed for want of a time,
 * name and email.
 */
export const CALCOM_TOOL_PARAMETERS: Record<"check_availability_cal" | "book_appointment_cal", Record<string, unknown>> = {
  check_availability_cal: {
    type: "object",
    properties: {
      start_date: {
        type: "string",
        description: "First day to search, as YYYY-MM-DD: the day the caller asked for (resolve 'next Tuesday' or 'tomorrow' against today's date).",
      },
      end_date: {
        type: "string",
        description: "Last day to search, as YYYY-MM-DD: the same day for a specific day, or a few days later for a vaguer request like 'next week'.",
      },
    },
    required: ["start_date"],
  },
  book_appointment_cal: {
    type: "object",
    properties: {
      start: {
        type: "string",
        description: "The appointment start, copied exactly (ISO 8601) from the available times the calendar check returned — the one the caller chose.",
      },
      name: { type: "string", description: "The caller's full name." },
      email: { type: "string", description: "The caller's email address, as confirmed with them." },
      phone: { type: "string", description: "The caller's phone number, if known." },
      notes: { type: "string", description: "A short summary of what the appointment is about." },
      address: { type: "string", description: "The address the appointment is at (for a site visit: the property's address and postcode), as confirmed with the caller." },
    },
    required: ["start", "name", "email"],
  },
};

export interface CalcomDefaults {
  apiKey?: string | null;
  eventTypeId?: string | number | null;
  timezone?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
}

/** Function nodes in an exported flow that are Cal.com presets without a webhook of their own. */
export function calcomPresetNodes(flowNodes: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(flowNodes)) return [];
  return flowNodes.filter(
    (n): n is Record<string, unknown> =>
      isRecord(n) && n.type === "function" && text(n.tool_id) in CALCOM_TOOL_TYPES && !text(n.url),
  );
}

/**
 * The call's tools with a Cal.com tool for each preset node that can be completed. A node that
 * already has a complete Cal.com tool, or no key / event type anywhere, is left as it was.
 */
export function withCalcomTools(input: {
  tools: ReadonlyArray<Record<string, unknown>>;
  flowNodes: unknown;
  /** The builder's nodes (with `data.toolApiKey` …), when the flow was loaded from the agent. */
  builderNodes?: unknown;
  /** The agent's `settings.booking`. */
  booking?: unknown;
  workspace?: CalcomDefaults | null;
}): Array<Record<string, unknown>> {
  const presets = calcomPresetNodes(input.flowNodes);
  const tools = input.tools.map((t) => ({ ...t }));
  if (presets.length === 0) return tools;
  const booking = isRecord(input.booking) ? input.booking : {};
  // Booking switched off for this agent: as on a Retell deploy, no Cal.com tools.
  if (booking.enabled === false) return tools;

  const builderData = new Map<string, Record<string, unknown>>();
  if (Array.isArray(input.builderNodes)) {
    for (const n of input.builderNodes) {
      if (isRecord(n) && isRecord(n.data)) builderData.set(text(n.id), n.data);
    }
  }
  const ws = input.workspace ?? {};

  for (const node of presets) {
    const toolId = text(node.tool_id);
    const existing = tools.findIndex((t) => text(t.tool_id) === toolId || (text(node.name) && text(t.name) === text(node.name)));
    const prev = existing >= 0 ? tools[existing]! : {};
    if (text(prev.url)) continue; // a webhook tool of the author's own
    if (text(prev.cal_api_key) && Number(prev.event_type_id) > 0) continue;

    const d = builderData.get(text(node.id)) ?? {};
    const apiKey = text(d.toolApiKey) || text(ws.apiKey);
    const eventTypeId = Number(text(d.toolEventTypeId) || text(booking.eventTypeId) || text(ws.eventTypeId) || 0);
    if (!apiKey || !(eventTypeId > 0)) continue;
    const timezone = text(d.toolTimezone) || text(ws.timezone);

    const type = CALCOM_TOOL_TYPES[toolId]!;
    const tool: Record<string, unknown> = {
      ...prev,
      tool_id: toolId,
      name: text(node.name) || text(prev.name) || toolId,
      type,
      parameters: isRecord(prev.parameters) ? prev.parameters : CALCOM_TOOL_PARAMETERS[type],
      cal_api_key: apiKey,
      event_type_id: eventTypeId,
      ...(timezone ? { timezone } : {}),
    };
    if (existing >= 0) tools[existing] = tool;
    else tools.push(tool);
  }
  return tools;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Today's date (YYYY-MM-DD) in an IANA timezone. */
export function todayInTimezone(timeZone: string, now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

function addDays(isoDay: string, days: number): string {
  const d = new Date(`${isoDay}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** How far ahead to look when the day asked for has nothing free. */
export const NEAREST_SLOT_SEARCH_DAYS = 14;

/**
 * The days to search, made safe. The model fills these in from the conversation and, with no
 * day named, used to invent one — often in the past, where Cal.com rightly has nothing — and the
 * caller was told there were no slots at all. A missing or unreadable start is today; a past one
 * becomes today; the end is at least the start and at most a month after it.
 */
export function availabilityWindow(startRaw: unknown, endRaw: unknown, today: string): { start: string; end: string } {
  const start0 = String(startRaw ?? "").trim().slice(0, 10);
  const end0 = String(endRaw ?? "").trim().slice(0, 10);
  const start = ISO_DAY.test(start0) && start0 >= today ? start0 : today;
  let end = ISO_DAY.test(end0) ? end0 : addDays(start, 6);
  if (end < start) end = addDays(start, 6);
  if (end > addDays(start, 31)) end = addDays(start, 31);
  return { start, end };
}

/** The wider search used when the window asked for has nothing free. */
export function nearestSlotWindow(today: string): { start: string; end: string } {
  return { start: today, end: addDays(today, NEAREST_SLOT_SEARCH_DAYS) };
}

/** Booking notes with the appointment address on its own line, so the team sees where to go. */
export function bookingNotes(notes: unknown, address: unknown): string | undefined {
  const n = String(notes ?? "").trim();
  const a = String(address ?? "").trim();
  const out = [a ? `Address: ${a}` : "", n].filter(Boolean).join("\n");
  return out || undefined;
}
