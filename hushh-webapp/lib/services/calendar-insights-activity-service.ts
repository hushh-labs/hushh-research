import type { InsightEvent } from "@/lib/calendar/calendar-insights-model";
import { sessionUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";
import { CalendarInsightsService } from "./calendar-insights-service";
import { GoogleCalendarService, privateScheduleRead, type CalendarDailyResponse } from "./google-calendar-service";
import { GoogleCalendarError, scheduleRequest } from "./google-calendar-transport";
import { shiftDate, weekDays } from "@/lib/calendar/calendar-schedule-model";
import { ApiService } from "./api-service";
import { boardBookingPayload } from "@/lib/calendar/calendar-board-booking";

type ActivityMode = "activity" | "archive" | "combined";
type ActivityPage = { account_id: string; events: Omit<InsightEvent, "account_id">[]; complete: boolean; page_limited?: boolean; memory_complete: boolean; next_offset: number | null; schedule_only?: boolean };
type CombinedActivityPayload = { account_id: string; activity: ActivityPage; archive: ActivityPage };

function hydrateActivityPage(
  value: ActivityPage,
  accountId: string,
  accountEmail: string | null,
  offset: number,
) {
  if (value?.account_id !== accountId || !Array.isArray(value.events) || typeof value.complete !== "boolean" ||
      !(value.next_offset === null || value.next_offset === offset + 1)) {
    throw new Error("This calendar returned incomplete information.");
  }
  return { ...value, events: value.events.map(event => ({ ...event, account_id: accountId, account_email: accountEmail || undefined })) };
}

export async function readCalendarActivity({
  accountId, accountEmail, today, timeZone, getIdToken, mode, offset = 0, signal,
}: {
  accountId: string; accountEmail: string | null; today: string; timeZone: string;
  getIdToken: () => Promise<string>; mode: "activity" | "history"; offset?: number; signal: AbortSignal;
}) {
  const wireMode: "activity" | "archive" = mode === "history" ? "archive" : mode;
  const params = { date: today, time_zone: timeZone, account_id: accountId, mode: wireMode, history_offset: offset };
  const value = await sessionUsesPrivateConnectorCustody()
    ? await privateCalendarActivity(params, signal)
    : await CalendarInsightsService.read<ActivityPage>("meetings", params, await getIdToken(), signal);
  return hydrateActivityPage(value, accountId, accountEmail, offset);
}

/** Read both activity and first archive page in a single backend request (falls back if unsupported). */
export async function readCalendarActivityCombined({
  accountId, accountEmail, today, timeZone, getIdToken, signal,
}: {
  accountId: string; accountEmail: string | null; today: string; timeZone: string;
  getIdToken: () => Promise<string>; signal: AbortSignal;
}) {
  const params = { date: today, time_zone: timeZone, account_id: accountId, mode: "combined" as const, history_offset: 0 };
  const raw = await sessionUsesPrivateConnectorCustody()
    ? await privateScheduleRead<CombinedActivityPayload>("calendar/insights", params, { signal })
    : await CalendarInsightsService.read<CombinedActivityPayload>("meetings", params, await getIdToken(), signal);
  if (!raw || raw.account_id !== accountId || !raw.activity || !raw.archive) {
    throw new Error("This calendar returned incomplete information.");
  }
  return {
    activity: hydrateActivityPage(raw.activity, accountId, accountEmail, 0),
    history: hydrateActivityPage(raw.archive, accountId, accountEmail, 0),
  };
}

async function privateCalendarActivity(
  params: { date: string; time_zone: string; account_id: string; mode: ActivityMode; history_offset: number },
  signal: AbortSignal,
): Promise<ActivityPage> {
  try {
    return await privateScheduleRead<ActivityPage>("calendar/insights", params, { signal });
  } catch (error) {
    if (!(error instanceof GoogleCalendarError) || error.reasonCode || ![404, 405].includes(error.status)) throw error;
  }

  // A prior agent can already support these modes through its older route.
  try {
    return await privateScheduleRead<ActivityPage>("calendar/meetings/library", params, { signal });
  } catch (error) {
    const unsupported = error instanceof GoogleCalendarError && (
      (!error.reasonCode && [404, 405].includes(error.status)) ||
      (error.status === 404 && error.reasonCode === "calendar_meeting_files_not_enabled") ||
      (error.status === 422 && error.reasonCode === "calendar_window_invalid")
    );
    if (!unsupported) throw error;
    if (params.mode !== "activity") {
      throw new GoogleCalendarError(
        "This private agent cannot read Insights history until it updates.",
        "calendar_insights_update_required", error.status,
      );
    }
  }

  // The Schedule range works on older agents. It cannot verify Insights history,
  // supply action revisions, or establish complete coverage for conflict writes.
  const days = weekDays(params.date);
  const date = shiftDate(days[0]!, -7), through = days[6]!;
  const range = await privateScheduleRead<CalendarDailyResponse & { through?: string }>(
    "calendar/schedule/today",
    { date, through, time_zone: params.time_zone, ...(params.account_id === "default" ? {} : { account_id: params.account_id }) },
    { signal },
  );
  if (range?.date !== date || range.through !== through || range.time_zone !== params.time_zone ||
      !Array.isArray(range.events)) {
    throw new Error("This calendar returned incomplete information.");
  }
  const events = range.events.flatMap(event => typeof event.id === "string" && event.id && event.self_response !== "declined"
    ? [{ id: event.id, calendar_id: event.calendar_id ?? "", title: event.title, start: event.start, end: event.end,
        status: event.status, event_type: event.event_type, transparency: event.transparency,
        occurrence_ref: event.occurrence_ref }]
    : []);
  return { account_id: params.account_id, events, complete: false, memory_complete: false, next_offset: null, schedule_only: true };
}

type ActionBase = {
  userId: string; accountId: string; zone: string; getVaultOwnerToken?: () => string | null;
  recoverVaultOwnerToken?: () => Promise<string | null>; isCurrent: () => boolean;
};
type Change =
  | { kind: "focus"; start: number; end: number; day: string; accountIds: string[] }
  | { kind: "shorten"; event: InsightEvent; day: string; minutes: number }
  | { kind: "agenda"; event: InsightEvent; day: string; text: string }
  | { kind: "undo"; event: InsightEvent; day: string; startAt: string; endAt: string };

export async function changeCalendarActivity(auth: ActionBase, change: Change) {
  const { userId, accountId, zone, isCurrent } = auth;
  const vault = auth.getVaultOwnerToken?.() || await auth.recoverVaultOwnerToken?.();
  if (!vault) throw new Error("Unlock your vault to change your calendar.");
  if (!isCurrent()) throw new DOMException("Calendar selection changed.", "AbortError");
  const pod = await sessionUsesPrivateConnectorCustody();
  let terms: object;
  if (change.kind === "focus") {
    const startAt = new Date(change.start).toISOString(), endAt = new Date(change.end).toISOString();
    terms = pod
      ? { action: "create", title: "Focus time", start_at: startAt, end_at: endAt, time_zone: zone, meeting_type: "in_person",
          account_id: accountId, focus_block: true }
      : { ...boardBookingPayload({
          userId, accountId, checkedAccountIds: change.accountIds, selectedDate: change.day, title: "Focus time",
          startAt, endAt, timeZone: zone, attendees: [], description: "", location: "", meetingType: "in_person", meetingLink: "",
        }), focus_block: true };
  } else {
    const event = change.event;
    terms = {
      ...(pod ? { event_ref: event.id, event_date: change.day, action: "reschedule" }
        : { user_id: userId, action: "reschedule", event_id: event.id, calendar_id: event.calendar_id, send_updates: true }),
      account_id: accountId, time_zone: zone, insights_action: change.kind, insights_revision: event.revision,
      ...(change.kind === "agenda" ? { description: change.text } : change.kind === "undo"
        ? { start_at: change.startAt, end_at: change.endAt }
        : { start_at: event.start?.dateTime, end_at: new Date(Date.parse(event.start!.dateTime!) + change.minutes * 60_000).toISOString() }),
    };
  }
  let review: { proposal_id: string; overlaps?: unknown[]; review_contract?: number; plan?: { board_conflicts?: unknown[]; review_contract?: number } };
  if (pod) {
    if (!isCurrent()) throw new DOMException("Calendar selection changed.", "AbortError");
    const response = await ApiService.ownerPodRequest("actions/calendar/proposals", {
      method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify(terms),
    }, false, undefined, undefined, isCurrent);
    if (!response.ok) throw new Error("Calendar changed or write access is unavailable. Refresh and retry.");
    review = await response.json();
  } else {
    review = await scheduleRequest("proposals", vault, terms);
  }
  if (!review.proposal_id) throw new Error("Calendar did not prepare this change.");
  if (change.kind === "focus" && (review.overlaps?.length || review.plan?.board_conflicts?.length)) {
    throw new Error("That focus window is no longer free. Check your calendars again.");
  }
  return GoogleCalendarService.executeProposal({
    vaultOwnerToken: vault, userId, accountId, proposalId: review.proposal_id, isEffectCurrent: isCurrent,
    ...(review.review_contract === 1 || (review.plan?.review_contract === 1 || review.plan?.review_contract === 2) ? { reviewContract: 1 } : {}),
  });
}


export async function saveCalendarOutcome(auth: ActionBase, event: InsightEvent, date: string, outcome: string) {
  const { accountId, zone, isCurrent } = auth;
  const vault = auth.getVaultOwnerToken?.() || await auth.recoverVaultOwnerToken?.();
  if (!vault) throw new Error("Unlock your vault to save an outcome.");
  if (!isCurrent()) throw new DOMException("Calendar selection changed.", "AbortError");
  const params = { account_id: accountId, date, time_zone: zone, outcome };
  const pod = await sessionUsesPrivateConnectorCustody();
  const options = { method: "POST", cache: "no-store" as const };
  if (!isCurrent()) throw new DOMException("Calendar selection changed.", "AbortError");
  const response = pod
    ? await ApiService.ownerPodRequest("actions/calendar/proposals", {
      ...options, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...params, action: "outcome", event_ref: event.id }),
    }, false, undefined, undefined, isCurrent)
    : await ApiService.apiFetch("/api/one/calendar/meetings/outcome", {
      ...options, headers: { Authorization: `Bearer ${vault}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...params, event_id: event.id, calendar_id: event.calendar_id }), isEffectCurrent: isCurrent,
    });
  if (!response.ok) throw new Error("The outcome could not be saved. Refresh and try again.");
  const result: { outcome?: string } = await response.json();
  if (!result.outcome) throw new Error("Calendar did not confirm the outcome.");
  return result.outcome;
}
