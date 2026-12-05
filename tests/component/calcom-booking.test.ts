import { afterEach, describe, expect, it, vi } from "vitest";

import { defaultNodeData } from "@/lib/builder/node-registry";
import type { FlowNode } from "@/lib/builder/types";
import { loadFlowFromAgent } from "@/lib/voice/graph/load";
import { CALCOM_TOOL_PARAMETERS, withCalcomTools } from "@/lib/voice/graph/calcom-tools.shared";
import { createVmHooks } from "@/lib/voice/graph/tools";
import { todayInTimezone } from "@/lib/voice/graph/calcom-tools.shared";
import {
  CALCOM_API_VERSIONS,
  cancelBooking,
  createBooking,
  getAvailableSlots,
  listEventTypes,
  parseSlots,
} from "@/lib/calendar/calcom.server";

type Call = { url: URL; init: RequestInit };
function mockCal(body: unknown, status = 200) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url: new URL(url), init });
      return new Response(JSON.stringify(body), { status });
    }),
  );
  return calls;
}
const header = (c: Call, name: string) => (c.init.headers as Record<string, string>)[name];

afterEach(() => vi.unstubAllGlobals());

function bookingAgent(calData: Record<string, unknown> = {}) {
  const nodes: FlowNode[] = [
    { id: "start", type: "flowNode", position: { x: 0, y: 0 }, data: { ...defaultNodeData("conversation"), isStart: true, dialogue: "Hello" } },
    {
      id: "avail",
      type: "flowNode",
      position: { x: 0, y: 200 },
      data: { ...defaultNodeData("function"), toolId: "check_availability", toolName: "check_availability_cal", ...calData },
    },
  ];
  return loadFlowFromAgent({ nodes, edges: [{ id: "e", source: "start", target: "avail" }] }, { agentName: "A" });
}

describe("Cal.com steps on a WEBEE Native call", () => {
  it("get the node's key and event type — they used to reach the call as a plain custom tool", async () => {
    const loaded = bookingAgent({ toolApiKey: "cal_live_node", toolEventTypeId: "42", toolTimezone: "Europe/London" });
    const plain = (loaded.flow.tools ?? []).find((t) => t.tool_id === "check_availability");
    expect(plain?.cal_api_key).toBeUndefined();

    const tools = withCalcomTools({ tools: loaded.flow.tools ?? [], flowNodes: loaded.flow.nodes, builderNodes: loaded.builderNodes });
    expect(tools.find((t) => t.tool_id === "check_availability")).toMatchObject({
      type: "check_availability_cal",
      cal_api_key: "cal_live_node",
      event_type_id: 42,
      timezone: "Europe/London",
    });

    // And the call engine now asks Cal.com for slots.
    // Days relative to today: the diary check never searches the past.
    const day = todayInTimezone("Europe/London");
    const next = new Date(`${day}T12:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    const nextDay = next.toISOString().slice(0, 10);
    const calls = mockCal({ status: "success", data: { [day]: [{ start: `${day}T09:00:00.000Z` }] } });
    const out = await createVmHooks({ tools }).executeTool({
      toolId: "check_availability",
      toolName: "check_availability_cal",
      toolType: "local",
      args: { start_date: day, end_date: nextDay },
      variables: {},
    });
    expect(out.ok).toBe(true);
    expect(JSON.parse(out.output).slots).toEqual([`${day}T09:00:00.000Z`]);
    expect(calls[0]!.url.pathname).toBe("/v2/slots");
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toMatchObject({ eventTypeId: "42", start: day, end: nextDay, timeZone: "Europe/London" });
    expect(header(calls[0]!, "Authorization")).toBe("Bearer cal_live_node");
  });

  it("tell the call engine what to collect — with no argument list, booking always failed", () => {
    const loaded = bookingAgent({ toolApiKey: "cal_live_node", toolEventTypeId: "42" });
    const tools = withCalcomTools({ tools: loaded.flow.tools ?? [], flowNodes: loaded.flow.nodes, builderNodes: loaded.builderNodes });
    const avail = tools.find((t) => t.tool_id === "check_availability") as { parameters?: { properties?: object; required?: string[] } };
    expect(Object.keys(avail.parameters?.properties ?? {})).toEqual(["start_date", "end_date"]);
    expect(CALCOM_TOOL_PARAMETERS.book_appointment_cal.required).toEqual(["start", "name", "email"]);
  });

  it("falls back to the agent's event type, then the workspace's Cal.com connection", () => {
    const loaded = bookingAgent();
    const tools = withCalcomTools({
      tools: loaded.flow.tools ?? [],
      flowNodes: loaded.flow.nodes,
      builderNodes: loaded.builderNodes,
      booking: { eventTypeId: "7" },
      workspace: { apiKey: "cal_live_ws", eventTypeId: 99, timezone: "Asia/Kolkata" },
    });
    expect(tools.find((t) => t.tool_id === "check_availability")).toMatchObject({
      cal_api_key: "cal_live_ws",
      event_type_id: 7,
      timezone: "Asia/Kolkata",
    });
  });

  it("adds nothing when Cal.com is not connected anywhere, or booking is off for the agent", () => {
    const loaded = bookingAgent();
    const none = withCalcomTools({ tools: loaded.flow.tools ?? [], flowNodes: loaded.flow.nodes, builderNodes: loaded.builderNodes });
    expect(none.find((t) => t.tool_id === "check_availability")?.cal_api_key).toBeUndefined();
    const off = withCalcomTools({
      tools: loaded.flow.tools ?? [],
      flowNodes: loaded.flow.nodes,
      booking: { enabled: false },
      workspace: { apiKey: "cal_live_ws", eventTypeId: 99 },
    });
    expect(off.find((t) => t.tool_id === "check_availability")?.cal_api_key).toBeUndefined();
  });

  it("leaves a preset the author pointed at their own webhook alone", () => {
    const loaded = bookingAgent({ httpUrl: "https://example.com/slots", toolApiKey: "cal_live_node", toolEventTypeId: "42" });
    const tools = withCalcomTools({ tools: loaded.flow.tools ?? [], flowNodes: loaded.flow.nodes, builderNodes: loaded.builderNodes });
    expect(tools.find((t) => t.tool_id === "check_availability")?.cal_api_key).toBeUndefined();
  });
});

describe("Cal.com v2 client", () => {
  it("asks /v2/slots with its API version, and reads both slot shapes", async () => {
    const calls = mockCal({ status: "success", data: { "2026-12-04": [{ start: "2026-12-04T09:00:00Z" }, { start: "2026-12-04T10:00:00Z" }] } });
    const slots = await getAvailableSlots("cal_live_x", { eventTypeId: 5, startTime: "2026-12-04", endTime: "2026-12-04" });
    expect(slots.map((s) => s.time)).toEqual(["2026-12-04T09:00:00Z", "2026-12-04T10:00:00Z"]);
    expect(header(calls[0]!, "cal-api-version")).toBe(CALCOM_API_VERSIONS.slots);
    expect(parseSlots({ slots: { "2026-12-04": [{ time: "2026-12-04T09:00:00Z" }] } })).toEqual([{ time: "2026-12-04T09:00:00Z" }]);
    expect(parseSlots({ "2026-12-04": ["2026-12-04T11:00:00Z"] })).toEqual([{ time: "2026-12-04T11:00:00Z" }]);
    expect(parseSlots({})).toEqual([]);
  });

  it("reads event type durations from the current field name", async () => {
    const calls = mockCal({ status: "success", data: [{ id: 1, title: "Intro call", slug: "intro", lengthInMinutes: 30 }] });
    expect(await listEventTypes("cal_live_x")).toEqual([{ id: 1, title: "Intro call", slug: "intro", length: 30 }]);
    expect(header(calls[0]!, "cal-api-version")).toBe(CALCOM_API_VERSIONS.eventTypes);
  });

  it("books and cancels on the bookings API version, and finds the video link in `location`", async () => {
    const calls = mockCal({ status: "success", data: { id: 9, uid: "bk_1", start: "2026-12-04T09:00:00Z", end: "2026-12-04T09:30:00Z", location: "https://cal.com/video/abc" } }, 201);
    const booked = await createBooking("cal_live_x", { eventTypeId: 5, start: "2026-12-04T09:00:00Z", name: "Ada", email: "ada@example.com", timeZone: "Europe/London" });
    expect(booked).toMatchObject({ id: 9, uid: "bk_1", meetingUrl: "https://cal.com/video/abc" });
    await cancelBooking("cal_live_x", "bk_1", "changed plans");
    expect(calls.map((c) => header(c, "cal-api-version"))).toEqual([CALCOM_API_VERSIONS.bookings, CALCOM_API_VERSIONS.bookings]);
    expect(calls[1]!.url.pathname).toBe("/v2/bookings/bk_1/cancel");
  });
});

describe("booking with a spoken phone number", () => {
  const tools = [
    { tool_id: "book_appointment", type: "book_appointment_cal", cal_api_key: "cal_live_x", event_type_id: 5, timezone: "Europe/London", phone_country_code: "44" },
  ];
  const book = (phone: string) =>
    createVmHooks({ tools }).executeTool({
      toolId: "book_appointment",
      toolName: "book_appointment_cal",
      toolType: "local",
      args: { start: "2026-12-07T09:45:00Z", name: "Ada", email: "ada@example.com", phone },
      variables: {},
    });
  const sentPhones: Array<string | undefined> = [];
  function calAcceptsOnly(valid: string) {
    sentPhones.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const phone = JSON.parse(String(init.body)).attendee?.phoneNumber as string | undefined;
        sentPhones.push(phone);
        if (phone === valid) return new Response(JSON.stringify({ status: "success", data: { uid: "bk1", start: "2026-12-07T09:45:00Z" } }), { status: 201 });
        const message = phone ? "attendeePhoneNumber invalid_number" : "Missing attendee phone number - it is required by the event type";
        return new Response(JSON.stringify({ status: "error", error: { message } }), { status: 400 });
      }),
    );
  }

  it("tries the number as already international when the agent's country code makes it invalid", async () => {
    calAcceptsOnly("+919964919000");
    const out = await book("91 9964 919 000");
    expect(out.ok).toBe(true);
    expect(sentPhones).toEqual(["+44919964919000", "+919964919000"]);
    expect(JSON.parse(out.output)).toMatchObject({ booking_id: "bk1", needs_phone: "no" });
  });

  it("asks the flow for the number again when no reading of it is accepted", async () => {
    calAcceptsOnly("+15550000000");
    const out = await book("91 9964 919 000");
    expect(out.ok).toBe(false);
    expect(JSON.parse(out.output)).toMatchObject({ needs_phone: "yes" });
    expect(sentPhones).toEqual(["+44919964919000", "+919964919000", undefined]);
  });
});
