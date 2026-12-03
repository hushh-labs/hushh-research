"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { eventInterval } from "@/lib/calendar/calendar-schedule-model";
import { readPrivateMeetingLibrary, type PrivateMeetingLibrary } from "@/lib/calendar/calendar-schedule-reads";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";
import { subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import type { MeetingLibrary } from "@/lib/services/calendar-insights-service";
import type { CalendarBoardAccount, CalendarBoardDay, CalendarEventSummary } from "@/lib/services/google-calendar-service";
import { meetingFor, readLibrary } from "./calendar-meeting-files";

export type ScheduleFileKinds = { notes: boolean; recording: boolean };
type Held = { key: string; shared: Record<string, MeetingLibrary>; private: PrivateMeetingLibrary | null; processing: boolean };

/** How long to wait before looking again for files Google is still preparing, and how many times. */
const RECHECK_MS = [30_000, 60_000, 120_000, 240_000];
/** Meetings that ended longer ago than this are not expected to still be processing. */
const PROCESSING_WINDOW_MS = 6 * 3_600_000;

/**
 * Owners whose private agent has said these doors are not switched on. Asking again every refresh
 * only repeats the same refusal, so it is remembered until the session or the vault changes.
 */
const NOT_ENABLED = "calendar_meeting_files_not_enabled";
const refused = new Set<string>();
let watching = false;
function refuse(userId: string) {
  if (!watching && typeof window !== "undefined") {
    watching = true;
    const forget = () => refused.clear();
    subscribeVaultSessionEpoch(forget); subscribeAuthSessionGeneration(forget);
  }
  refused.add(userId);
}
export function clearRefusedMeetingFiles() { refused.clear(); }

/**
 * Which completed meetings of the day have a recording or notes the owner can actually open, for
 * either hosting: the shared hub's Insights library, or a private agent's own. A file counts only when
 * it is generated, available and readable by the selected account. Files Google is still preparing are
 * looked for again a few times, with growing waits, and then left to the next sync or refresh.
 */
export function useScheduleFiles({ enabled, userId, board, accounts, date, zone, scopeKey, privateOwner, now, getIdToken }: {
  enabled: boolean; userId: string; board: CalendarBoardDay | null; accounts: CalendarBoardAccount[]; date: string; zone: string; scopeKey: string; privateOwner: boolean; now: number;
  getIdToken: () => Promise<string>;
}): (event: CalendarEventSummary) => ScheduleFileKinds | null {
  const [held, setHeld] = useState<Held>({ key: "", shared: {}, private: null, processing: false });
  const [tick, setTick] = useState(0);
  const attempts = useRef({ key: "", count: 0 });
  const token = useRef(getIdToken);
  useEffect(() => { token.current = getIdToken; });
  const live = useRef(scopeKey);
  useEffect(() => { live.current = scopeKey; });
  const loaded = Boolean(board);
  const eventsPresent = accounts.some(account => account.status === "complete" && account.events.length);

  useEffect(() => {
    if (!enabled || !loaded || !eventsPresent) return;
    const controller = new AbortController();
    const owner = snapshotValidatedAuthSessionOwner();
    const current = () => !controller.signal.aborted && live.current === scopeKey && (!owner || isValidatedAuthSessionOwnerCurrent(owner));
    void (async () => {
      let shared: Record<string, MeetingLibrary> = {}, priv: PrivateMeetingLibrary | null = null;
      try {
        if (privateOwner) {
          if (!refused.has(userId)) priv = await readPrivateMeetingLibrary({ firebaseIdToken: await token.current(), date, timeZone: zone, signal: controller.signal, isEffectCurrent: current });
        } else {
          const rows = await Promise.all(accounts.filter(account => account.status === "complete" && account.events.length).map(account =>
            readLibrary(userId, account.account_id, date, zone, () => token.current(), controller.signal).then(library => [account.account_id, library] as const).catch(() => null)));
          shared = Object.fromEntries(rows.filter((row): row is readonly [string, MeetingLibrary] => row !== null));
        }
      } catch (failure) {
        // No file actions are offered for a day that could not be checked, and a door that is off stays unasked.
        if (privateOwner && failure instanceof GoogleCalendarError && failure.reasonCode === NOT_ENABLED) refuse(userId);
      }
      if (!current()) return;
      const recentlyEnded = (event: CalendarEventSummary) => { const end = eventInterval(event)?.end; return end !== undefined && end <= now && now - end < PROCESSING_WINDOW_MS; };
      const processing = accounts.flatMap(account => account.events).some(event => {
        if (!recentlyEnded(event)) return false;
        if (priv) { const row = priv.meetings.find(item => event.id && item.ids.includes(event.id)); return Boolean(row && !row.artifact_kinds.length && (row.file_state === "processing" || Object.values(row.availability).includes("processing" as never))); }
        const meeting = meetingFor(shared[event.account_id || "default"] ?? null, event);
        return Boolean(meeting && !meeting.artifact_kinds.length && (meeting.file_state === "processing" || Object.values(meeting.availability).some(state => state === "processing")));
      });
      setHeld({ key: scopeKey, shared, private: priv, processing });
    })();
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, enabled, loaded, eventsPresent, tick]);

  // Files Google is still preparing: look again a bounded number of times while the page is open.
  useEffect(() => {
    if (!enabled || held.key !== scopeKey || !held.processing) return;
    if (attempts.current.key !== scopeKey) attempts.current = { key: scopeKey, count: 0 };
    const wait = RECHECK_MS[attempts.current.count];
    if (wait === undefined) return;
    const timer = setTimeout(() => {
      if (document.visibilityState !== "visible") return;
      attempts.current.count += 1;
      setTick(value => value + 1);
    }, wait);
    return () => clearTimeout(timer);
  }, [held, scopeKey, enabled]);

  return useCallback((event: CalendarEventSummary) => {
    if (held.key !== scopeKey) return null;
    const end = eventInterval(event)?.end;
    // A meeting that has not ended has no files; ask nothing and offer nothing.
    if (end === undefined || end > now) return null;
    if (held.private) {
      const row = held.private.meetings.find(item => event.id && item.ids.includes(event.id));
      return row ? { notes: row.artifact_kinds.includes("notes"), recording: row.artifact_kinds.includes("recording") } : null;
    }
    const meeting = meetingFor(held.shared[event.account_id || "default"] ?? null, event);
    return meeting ? { notes: meeting.artifact_kinds.includes("notes"), recording: meeting.artifact_kinds.includes("recording") } : null;
  }, [held, scopeKey, now]);
}
