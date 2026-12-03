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

    const tool: Record<string, unknown> = {
      ...prev,
      tool_id: toolId,
      name: text(node.name) || text(prev.name) || toolId,
      type: CALCOM_TOOL_TYPES[toolId],
      cal_api_key: apiKey,
      event_type_id: eventTypeId,
      ...(timezone ? { timezone } : {}),
    };
    if (existing >= 0) tools[existing] = tool;
    else tools.push(tool);
  }
  return tools;
}
