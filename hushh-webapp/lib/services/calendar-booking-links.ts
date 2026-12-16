import { ApiService, getApiBaseUrl } from "@/lib/services/api-service";

export type Slot = { start_at: string; end_at: string; date: string };
export type Receipt = Omit<Slot, "date"> & {
  status: "confirmed" | "pending" | "cancelled";
  title: string;
  meet?: string;
  manage_token: string;
  receipt_only?: boolean;
  location?: { kind: string; value: string };
};
export type Page = {
  event: {
    title: string;
    description: string;
    duration_minutes: number;
    custom_questions: string[];
    requires_owner_confirmation: boolean;
  };
  location_kind: string;
  month: string;
  slots: Slot[];
  day_counts: Record<string, number>;
  first_available_date: string | null;
  booking?: Receipt;
  cancel_only?: boolean;
};
export class BookingConfirmationPending extends Error {}
export type Hold = { hold_id: string; expires_at: string };
export type Shift = { start: string; end: string };
export type Schedule = {
  id: string;
  name: string;
  time_zone: string;
  weekly: Record<string, Shift[]>;
  overrides: Record<string, Shift[]>;
};
export type Settings = {
  title: string;
  duration_minutes: number;
  location_config: { kind: string; value: string };
  destination_account_id: string;
  conflict_account_ids: string[];
  requires_owner_confirmation: boolean;
  custom_questions: string[];
  schedule_id?: string | null;
  max_uses?: number | null;
  expires_at?: string | null;
  before_buffer_minutes?: number;
  after_buffer_minutes?: number;
  minimum_notice_minutes?: number;
  booking_window_days?: number;
  daily_booking_limit?: number | null;
  slot_interval_minutes?: number | null;
  description?: string;
  is_active?: boolean;
};
export type Link = {
  id: string;
  public_token: string;
  url?: string;
  event: Settings;
  uses: number;
};
export type Account = { id: string; label: string; email?: string | null; writable: boolean };
export type Review = {
  accounts: Account[];
  schedule?: Schedule;
  schedule_preview?: Schedule;
  event?: Settings;
  id: string;
};
export type Workspace = {
  accounts: Account[];
  links: Link[];
  schedules: Schedule[];
  bookings: {
    id: string;
    status: string;
    title: string;
    start_at: string;
    untrusted_external_content: {
      guest_name: string;
      guest_email: string;
      guest_notes: string;
      custom_answers: string[];
    };
  }[];
};
export function bookingUrl(token: string) {
  return window.location.origin + "/calendar/book#" + token;
}
export function localZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
async function request<T>(
  path: string,
  authorization: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const owner = path === "owner";
  const base = owner ? getApiBaseUrl() : "";
  const response = await fetch(base + "/api/one/calendar/booking/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: authorization,
      "Content-Type": "application/json",
    },
    cache: "no-store",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const detail = data?.detail;
    if (!owner && detail?.code === "calendar_booking_confirmation_pending") {
      throw new BookingConfirmationPending("Google Calendar is still confirming the meeting. Check this booking again.");
    }
    let message = typeof detail === "string" ? detail : "Check the details and try again.";
    if (response.status === 429) message = "Please wait a minute and retry.";
    else if (owner) {
      if (detail?.code === "AGENT_PRIVATE_RUNTIME_REQUIRED") {
        message = "Public booking links are unavailable for this private Calendar setup.";
      } else if (response.status === 401) {
        message = detail?.code === "calendar_reauthorization_required"
          ? "Google Calendar needs authorization before this booking link can be saved."
          : "Sign in again to manage booking links.";
      } else if (typeof detail?.code === "string" && typeof detail?.message === "string") {
        message = detail.message;
      } else if (response.status === 409 || response.status === 410) {
        message = "The booking settings or Calendar access changed. Review them and try again.";
      } else if (response.status >= 500) {
        message = "The booking service is temporarily unavailable. Try again shortly.";
      } else if (Array.isArray(detail)) {
        message = "Check the booking details and try again.";
      }
    }
    throw new Error(message);
  }
  return data;
}
type PrivateApproval = {
  private_approval: { pod_id: string; grant: Record<string, unknown> };
};

export async function ownerRequest<T>(token: string, options: { action: string; [key: string]: unknown }) {
  const authorization = "Bearer " + token;
  const body = { time_zone: localZone(), ...options };
  if (options.action !== "confirm") return request<T>("owner", authorization, body);
  const result = await request<T | PrivateApproval>("owner", authorization, body);
  if (!result || typeof result !== "object" || !("private_approval" in result)) return result as T;
  const { pod_id, grant } = result.private_approval;
  const response = await ApiService.ownerPodRequest("calendar/booking/owner-grant", {
    method: "POST",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(grant),
  }, false, undefined, pod_id);
  const data = await response.json().catch(() => null);
  if (!response.ok || typeof data?.capability !== "string") {
    throw new Error("Your private agent could not approve this booking link. Review it and try again.");
  }
  return request<T>("owner", authorization, { ...body, private_capability: data.capability });
}
export function loadMonth(
  token: string,
  time_zone: string,
  month: string,
  signal: AbortSignal,
) {
  return request<Page>(
    "public?" + new URLSearchParams({ time_zone, ...(month ? { month } : {}) }),
    "Booking " + token,
    undefined,
    signal,
  );
}
export function guestRequest<T>(token: string, body: object) {
  return request<T>("public", "Booking " + token, body);
}

export function loadBookingReceipt(token: string, time_zone: string, signal: AbortSignal) {
  return request<Receipt>(
    "public?" + new URLSearchParams({ time_zone, receipt_only: "true" }),
    "Booking " + token,
    undefined,
    signal,
  );
}
