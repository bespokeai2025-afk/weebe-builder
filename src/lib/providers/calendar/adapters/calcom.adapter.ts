import type { CalendarProvider, CalendarSlot, CalendarBooking, CalendarBookingResult } from "../interface";
import {
  cancelBooking,
  createBooking,
  getAvailableSlots,
  getCalcomUserTimezone,
  listEventTypes,
} from "@/lib/calendar/calcom.server";

/**
 * Cal.com behind the provider framework, through the shared v2 client (`calcom.server.ts`).
 *
 * This used to call Cal.com's v1 API (`api.cal.com/v1`, `?apiKey=`), which Cal.com has retired —
 * so the provider health check reported a working key as down, and availability, booking and
 * cancelling here failed.
 */
export class CalComAdapter implements CalendarProvider {
  readonly name = "calcom";

  constructor(private readonly apiKey: string) {
    if (!apiKey) throw new Error("Cal.com API key is required for CalComAdapter");
  }

  async getAvailability(
    eventTypeId: string | number,
    dateFrom: string,
    dateTo: string,
  ): Promise<CalendarSlot[]> {
    const slots = await getAvailableSlots(this.apiKey, {
      eventTypeId: Number(eventTypeId),
      startTime: dateFrom,
      endTime: dateTo,
    });
    return slots.map((s) => ({ start: s.time, end: s.time, available: true }));
  }

  async createBooking(booking: CalendarBooking): Promise<CalendarBookingResult> {
    const timeZone = booking.timezone || (await getCalcomUserTimezone(this.apiKey)) || "UTC";
    const created = await createBooking(this.apiKey, {
      eventTypeId: Number(booking.eventTypeId),
      start: booking.start,
      name: booking.name,
      email: booking.email,
      phone: booking.phone || undefined,
      timeZone,
      notes: booking.notes || undefined,
    });
    return {
      bookingId: created.id,
      uid: created.uid,
      status: "ACCEPTED",
      meetUrl: created.meetingUrl,
    };
  }

  /** Cal.com v2 cancels by booking uid. */
  async cancelBooking(bookingId: string | number, reason?: string): Promise<void> {
    await cancelBooking(this.apiKey, String(bookingId), reason);
  }

  async healthCheck(): Promise<boolean> {
    try {
      await listEventTypes(this.apiKey);
      return true;
    } catch {
      return false;
    }
  }
}
