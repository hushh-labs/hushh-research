"use client";

import { useEffect, useRef, useState } from "react";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { fileKey, type FileKind } from "@/lib/calendar/calendar-insights-library-model";
import { coalescedInsightsRead, insightsResourceKey, insightsSnapshot, storeInsightsSnapshot } from "@/lib/calendar/calendar-insights-resource";
import type { MeetingLibrary } from "@/lib/services/calendar-insights-service";
import { readPrivateMeetingLibrary, type PrivateMeetingLibrary } from "@/lib/calendar/calendar-schedule-reads";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";
import { CacheService } from "@/lib/services/cache-service";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { readLibrary } from "./calendar-meeting-files";

/** How many days back the bounded summary index looks in one cached request. */
export const FILE_INDEX_DAYS = 14;

export type FileIndex = {
  /** Notes and recordings found for recent meetings, by meeting. */
  files: ReadonlyMap<string, readonly FileKind[]>;
  missing: ReadonlySet<string>;
  state: "off" | "loading" | "ready";
};

const OFF: FileIndex = { files: new Map(), missing: new Set(), state: "off" };

type CachedFileIndex = { files: [string, FileKind[]][]; missing: string[]; state: FileIndex["state"] };

function hydrateCached(cached: CachedFileIndex): FileIndex {
  return {
    files: new Map(cached.files),
    missing: new Set(cached.missing),
    state: cached.state,
  };
}

/**
 * Which recent meetings have notes or a recording, read in one bounded cached summary request
 * per connected account (instead of 14 sequential per-day POSTs). A remembered answer paints at
 * once and is re-checked after a minute; a failed read is never remembered. Never asks for a new
 * permission and never retries disabled doors in a loop.
 */
export function useMeetingFileIndex({ enabled, userId, accountIds, today, zone, getIdToken, privateOwner = false, generation, days = FILE_INDEX_DAYS }: {
  enabled: boolean; privateOwner?: boolean; generation?: string; days?: number; userId: string; accountIds: readonly string[]; today: string; zone: string;
  getIdToken: () => Promise<string>;
}): FileIndex {
  const identity = JSON.stringify([enabled, userId, accountIds, today, zone, privateOwner, generation, days]);
  const [read, setRead] = useState<{ identity: string; value: FileIndex }>({ identity: "", value: OFF });
  const token = useRef(getIdToken);
  const accounts = useRef(accountIds);
  useEffect(() => { token.current = getIdToken; accounts.current = accountIds; });

  useEffect(() => {
    const ids = accounts.current;
    if (!enabled || !ids.length) return;
    const owner = snapshotValidatedAuthSessionOwner();
    const epoch = snapshotVaultSessionEpoch();
    const cacheKey = insightsResourceKey(userId, [
      "meeting-file-index", ids, today, zone, days, generation, privateOwner, owner?.generation, epoch,
    ]);
    const fresh = Boolean(CacheService.getInstance().peek(cacheKey)?.isFresh);
    const kept = insightsSnapshot<CachedFileIndex>(cacheKey);
    if (kept) setRead({ identity, value: { ...hydrateCached(kept), state: fresh ? kept.state : "loading" } });
    if (fresh) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && isVaultSessionEpochCurrent(epoch) && (!owner || isValidatedAuthSessionOwnerCurrent(owner));
    const files = new Map<string, FileKind[]>();
    const missing = new Set<string>();
    let allowed = 0, failed = 0;
    const add = (accountId: string, calendarId: string, id: string, kinds: readonly FileKind[]) => {
      const key = fileKey({ account_id: accountId, calendar_id: calendarId, id });
      if (kinds.length) files.set(key, [...new Set([...(files.get(key) ?? []), ...kinds])]);
    };
    const publish = (state: FileIndex["state"]) => {
      if (current()) setRead({ identity, value: { files: new Map(files), missing: new Set(missing), state } });
    };
    void (async () => {
      await Promise.all(ids.map(async accountId => {
        if (!current()) return;
        try {
          const privatePages = async () => {
            const page = (cursor: string | null) => coalescedInsightsRead(
              insightsResourceKey(userId, ["private-library", accountId, today, zone, days, generation, cursor]), controller.signal,
              async signal => readPrivateMeetingLibrary({
                date: today, timeZone: zone, accountId, days, cursor, firebaseIdToken: await token.current(), signal,
              }));
            let library = await page(null);
            const seen = new Set<string>();
            while (current() && library.meeting_file_access === "ready" && library.next_cursor
              && seen.size < 10 && !seen.has(library.next_cursor)) {
              seen.add(library.next_cursor);
              try {
                const next = await page(library.next_cursor);
                library = { ...next, meetings: [...library.meetings, ...next.meetings] };
              } catch (error) {
                // A transient failure leaves earlier verified pages usable, but never cache
                // the partial index or keep files across an account or grant rejection.
                const transient = error instanceof GoogleCalendarError
                  ? error.recovery === "retry" && (error.status >= 500 || [0, 408, 429].includes(error.status))
                  : error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError");
                if (!transient || !current()) throw error;
                break;
              }
            }
            if (!library.complete || library.next_cursor) failed += 1;
            return library;
          };
          const library: PrivateMeetingLibrary | MeetingLibrary = privateOwner
            ? await privatePages()
            : await readLibrary(userId, accountId, today, zone, () => token.current(), controller.signal, days);
          if (!current()) return;
          if (library.meeting_file_access === "missing") {
            missing.add(accountId);
            return;
          }
          if (library.meeting_file_access !== "ready") return;
          allowed += 1;
          for (const meeting of library.meetings) {
            if ("sources" in meeting) {
              add(accountId, meeting.calendar_id, meeting.id, meeting.artifact_kinds);
              for (const source of meeting.sources) add(accountId, source.calendar_id, source.event_id, meeting.artifact_kinds);
            } else {
              // Private event IDs are opaque and already bind the calendar.
              for (const id of [meeting.id, ...meeting.ids]) add(accountId, "", id, meeting.artifact_kinds);
            }
          }
        } catch {
          // Stop cleanly on disabled/unavailable doors rather than looping.
          failed += 1;
        }
      }));
      if (!current()) return;
      const finalState: FileIndex["state"] = allowed ? "ready" : "off";
      if (!failed) storeInsightsSnapshot<CachedFileIndex>(cacheKey, {
        files: Array.from(files.entries()),
        missing: Array.from(missing),
        state: finalState,
      });
      publish(finalState);
    })();
    return () => controller.abort();
  }, [identity, enabled, userId, today, zone, privateOwner, generation, days]);

  return read.identity === identity ? read.value : OFF;
}
