export type Slot = { start_at: string; end_at: string; date: string };
export type Receipt = Omit<Slot, "date"> & {
  status: "confirmed" | "pending" | "cancelled";
  title: string;
  meet?: string;
  manage_token: string;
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
export type Account = { id: string; label: string; writable: boolean };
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
  const response = await fetch("/api/one/calendar/booking/" + path, {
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
  if (!response.ok || !data)
    throw new Error(
      response.status === 429
        ? "Please wait a minute and retry."
        : data?.detail?.code === "AGENT_PRIVATE_RUNTIME_REQUIRED"
          ? "Booking links require hosted access to Google Calendar."
          : typeof data?.detail === "string"
            ? data.detail
            : "Check the details and try again.",
    );
  return data;
}
export function ownerRequest<T>(token: string, options: object) {
  return request<T>("owner", "Bearer " + token, {
    time_zone: localZone(),
    ...options,
  });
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
