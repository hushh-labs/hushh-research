import type { InsightEvent } from "@/lib/calendar/calendar-insights-model";
import { sessionUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";
import { CalendarInsightsService } from "./calendar-insights-service";
import { GoogleCalendarService, privateScheduleRead } from "./google-calendar-service";
import { scheduleRequest } from "./google-calendar-transport";
import { ApiService } from "./api-service";
import { boardBookingPayload } from "@/lib/calendar/calendar-board-booking";

type ActivityPage = { account_id: string; events: Omit<InsightEvent, "account_id">[]; complete: boolean; memory_complete: boolean; next_offset: number | null };

export async function readCalendarActivity({
  accountId, accountEmail, today, timeZone, getIdToken, mode, offset = 0, signal,
}: {
  accountId: string; accountEmail: string | null; today: string; timeZone: string;
  getIdToken: () => Promise<string>; mode: "activity" | "history"; offset?: number; signal: AbortSignal;
}) {
  const params = { date: today, time_zone: timeZone, account_id: accountId, mode: mode === "history" ? "archive" : mode, history_offset: offset };
  const value = await sessionUsesPrivateConnectorCustody()
    ? await privateScheduleRead<ActivityPage>("calendar/meetings/library", params, { signal })
    : await CalendarInsightsService.read<ActivityPage>("meetings", params, await getIdToken(), signal);
  if (value?.account_id !== accountId || !Array.isArray(value.events) || typeof value.complete !== "boolean" ||
      !(value.next_offset === null || value.next_offset === offset + 1)) {
    throw new Error("This calendar returned incomplete information.");
  }
  return { ...value, events: value.events.map(event => ({ ...event, account_id: accountId, account_email: accountEmail || undefined })) };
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
