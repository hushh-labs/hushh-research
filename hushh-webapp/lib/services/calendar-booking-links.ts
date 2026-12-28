import { ApiService, getApiBaseUrl } from "@/lib/services/api-service";
import { snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { knownConnectorCustody } from "@/lib/one/connector-custody";

export type Slot = { start_at: string; end_at: string; date: string };
export type Receipt = Omit<Slot, "date"> & {
  status: "confirmed" | "pending" | "cancelled";
  title: string;
  meet?: string;
  manage_token: string;
  /** `<link code>.<booking code>`, the short private address of this booking. Absent for bookings of older links. */
  receipt_code?: string;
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
  host?: { name?: string | null; photo_url?: string | null };
};
export class BookingConfirmationPending extends Error {}
/** The owner revoked this link for good. */
export class BookingRevoked extends Error {}
/** The host's calendar no longer has the chosen time (another booking or a new meeting took it). */
export class BookingSlotTaken extends Error {}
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
/** The private address of a booking: short and first-party when the booking has a receipt code, the full link otherwise. */
export function bookingReceiptUrl(receipt: Pick<Receipt, "receipt_code" | "manage_token">) {
  return receipt.receipt_code ? window.location.origin + "/b/r/" + receipt.receipt_code : bookingUrl(receipt.manage_token);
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
    if (!owner && detail?.code === "booking_revoked") throw new BookingRevoked("This booking link has been revoked.");
    if (!owner && response.status === 409) throw new BookingSlotTaken("That time was just taken.");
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
  if (!owner && data.status === "expired") {
    throw new Error("This time is no longer held. Refresh and choose another time.");
  }
  return data;
}
type PrivateReview = {
  private_review_required: { pod_id: string };
};
type PrivateApproval = {
  private_approval: { pod_id: string; grant: Record<string, unknown> };
};

async function privateOwnerRequest<T>(
  route: "owner-review" | "owner-grant",
  podId: string | undefined,
  body: object,
): Promise<T> {
  const response = await ApiService.ownerPodRequest("calendar/booking/" + route, {
    method: "POST",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, false, undefined, podId);
  const data = await response.json().catch(() => null);
  if (response.status === 404 || response.status === 405) {
    throw new Error("Booking links are unavailable on this private agent. Try again after it updates.");
  }
  if (!response.ok || data == null) {
    throw new Error("Your private agent could not complete this booking link request. Try again.");
  }
  return data as T;
}

export async function ownerRequest<T>(token: string, options: { action: string; [key: string]: unknown }) {
  const authorization = "Bearer " + token;
  const body = { time_zone: localZone(), ...options };
  // An owner already known to run on a private pod goes straight to it for a read or a review: the hub's only
  // answer to those is "ask the pod", so that hop is skipped. Any refusal falls back to the hub's own routing.
  const ownerId = snapshotValidatedAuthSessionOwner()?.userId;
  if ((options.action === "workspace" || options.action === "review") && ownerId && knownConnectorCustody(ownerId) === true) {
    try {
      return await privateOwnerRequest<T>("owner-review", undefined, body);
    } catch {
      // Fall through to the hub, which names the serving pod itself.
    }
  }
  const result = await request<T | PrivateReview | PrivateApproval>("owner", authorization, body);
  if (!result || typeof result !== "object") return result as T;
  if ("private_review_required" in result) {
    if (options.action !== "workspace" && options.action !== "review") {
      throw new Error("The booking review changed. Review it and try again.");
    }
    return privateOwnerRequest<T>("owner-review", result.private_review_required.pod_id, body);
  }
  if (!("private_approval" in result)) return result as T;
  if (options.action !== "confirm") {
    throw new Error("Confirm the booking review before approving the link.");
  }
  const { pod_id, grant } = result.private_approval;
  const approval = await privateOwnerRequest<{ capability: string }>("owner-grant", pod_id, grant);
  if (typeof approval.capability !== "string") {
    throw new Error("Your private agent could not approve this booking link. Review it and try again.");
  }
  return request<T>("owner", authorization, { ...body, private_capability: approval.capability });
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
