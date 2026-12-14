import { z } from "zod";
import { ApiService } from "./api-service";
import { calendarError } from "./google-calendar-transport";

const eventTime = z.object({ date: z.string().optional(), dateTime: z.string().optional(), timeZone: z.string().optional() }).strict().nullable();
const eventsSchema = z.object({
  events: z.array(z.object({
    id: z.string().regex(/^[a-f0-9]{64}$/), title: z.string(), start: eventTime, end: eventTime,
    status: z.string().nullable(), conference_url: z.string().url().optional(),
  }).strict()).max(500),
  time_zone: z.string().nullable(), truncated: z.boolean(),
}).strict();
const mailSchema = z.object({
  items: z.array(z.object({ key: z.string().regex(/^[a-f0-9]{64}$/), title: z.string().min(1).max(240) }).strict()).max(25),
  complete: z.boolean(), scope: z.literal("recent_threads"),
}).strict();

/** Typed, bounded content reads on the owner's admitted pod; never the hub. */
export async function privateCalendarEvents(input: { startAt: string; endAt: string; signal?: AbortSignal }) {
  const response = await ApiService.ownerPodRequest("calendar/events", {
    method: "POST", cache: "no-store", signal: input.signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ start_at: input.startAt, end_at: input.endAt }),
  });
  if (!response.ok) throw await calendarError(response, "Calendar tasks couldn’t load.");
  const value = eventsSchema.parse(await response.json());
  input.signal?.throwIfAborted();
  return value;
}

export class PrivateMailConnectionRequiredError extends Error {
  readonly code = "MAIL_CONNECTION_REQUIRED";

  constructor() {
    super("MAIL_CONNECTION_REQUIRED");
    this.name = "PrivateMailConnectionRequiredError";
  }
}

export async function privateMailTasks(input: { signal?: AbortSignal; isCurrent: () => boolean }) {
  const response = await ApiService.ownerPodRequest("gmail/todos", {
    method: "GET", cache: "no-store", signal: input.signal,
  }, false, undefined, undefined, input.isCurrent);
  if (!response.ok) {
    if (response.status === 409) {
      const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
      const detail = (payload?.detail && typeof payload.detail === "object" ? payload.detail : payload) as Record<string, unknown> | null;
      const code = String(detail?.code ?? detail?.reason_code ?? "");
      if (code === "MAIL_CONNECTION_REQUIRED" || code === "mail_connection_required") {
        throw new PrivateMailConnectionRequiredError();
      }
    }
    throw new Error("Email tasks couldn’t load.");
  }
  const result = mailSchema.parse(await response.json());
  if (!input.isCurrent()) throw new DOMException("Session changed", "AbortError");
  return result;
}
