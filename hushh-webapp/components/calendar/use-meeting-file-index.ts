"use client";

import { useEffect, useRef, useState } from "react";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { fileKey, type FileKind } from "@/lib/calendar/calendar-insights-library-model";
import type { MeetingLibrary } from "@/lib/services/calendar-insights-service";
import { readPrivateMeetingLibrary, type PrivateMeetingLibrary } from "@/lib/calendar/calendar-schedule-reads";
import { shiftDate } from "@/lib/calendar/calendar-schedule-model";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { readLibrary } from "./calendar-meeting-files";

/** How many days back the index looks. Older meetings still list; their files are checked when opened. */
export const FILE_INDEX_DAYS = 14;

export type FileIndex = {
  /** Notes and recordings found for recent meetings, by meeting. */
  files: ReadonlyMap<string, readonly FileKind[]>;
  missing: ReadonlySet<string>;
  state: "off" | "loading" | "ready";
};

const OFF: FileIndex = { files: new Map(), missing: new Set(), state: "off" };

/**
 * Which recent meetings have notes or a recording, read from the same meeting library the files
 * view uses and only for accounts that already allowed that access. It never asks for a new
 * permission and never opens a sign-in: with nothing allowed, or any single day failing, the page
 * simply shows Calendar-only meetings. A day that fails is skipped, not retried in a loop.
 */
export function useMeetingFileIndex({ enabled, userId, accountIds, today, zone, getIdToken, privateOwner = false, generation }: {
  enabled: boolean; privateOwner?: boolean; generation?: string; userId: string; accountIds: readonly string[]; today: string; zone: string;
  getIdToken: () => Promise<string>;
}): FileIndex {
  const identity = JSON.stringify([enabled, userId, accountIds, today, zone, privateOwner, generation]);
  const [read, setRead] = useState<{ identity: string; value: FileIndex }>({ identity: "", value: OFF });
  const token = useRef(getIdToken);
  const accounts = useRef(accountIds);
  useEffect(() => { token.current = getIdToken; accounts.current = accountIds; });

  useEffect(() => {
    const ids = accounts.current;
    if (!enabled || !ids.length) return;
    const controller = new AbortController();
    const owner = snapshotValidatedAuthSessionOwner();
    const epoch = snapshotVaultSessionEpoch();
    const current = () => !controller.signal.aborted && isVaultSessionEpochCurrent(epoch) && (!owner || isValidatedAuthSessionOwnerCurrent(owner));
    const files = new Map<string, FileKind[]>();
    const missing = new Set<string>();
    let allowed = 0;
    const add = (accountId: string, calendarId: string, id: string, kinds: readonly FileKind[]) => {
      const key = fileKey({ account_id: accountId, calendar_id: calendarId, id });
      if (kinds.length) files.set(key, [...new Set([...(files.get(key) ?? []), ...kinds])]);
    };
    const publish = (state: FileIndex["state"]) => {
      if (current()) setRead({ identity, value: { files: new Map(files), missing: new Set(missing), state } });
    };
    void (async () => {
      await Promise.all(ids.map(async accountId => {
        for (let back = 0; back < FILE_INDEX_DAYS; back += 1) {
          if (!current()) return;
          try {
            const date = shiftDate(today, -back);
            let cursor: string | null = null;
            const seen = new Set<string>();
            do {
              const library: PrivateMeetingLibrary | MeetingLibrary = privateOwner
                ? await readPrivateMeetingLibrary({ date, timeZone: zone, accountId, cursor, firebaseIdToken: await token.current(), signal: controller.signal, isEffectCurrent: current })
                : await readLibrary(userId, accountId, date, zone, () => token.current(), controller.signal);
              if (!current()) return;
              if (library.meeting_file_access === "missing") {
                missing.add(accountId);
                for (const key of files.keys()) if (JSON.parse(key)[0] === accountId) files.delete(key);
                publish("loading");
                return;
              }
              if (library.meeting_file_access !== "ready") break;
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
              cursor = privateOwner ? library.next_cursor : null;
              if (!cursor || seen.has(cursor)) break;
              seen.add(cursor);
            } while (seen.size < 10 && current());
            publish("loading");
          } catch {
            if (!current() || privateOwner) return;
          }
        }
      }));
      publish(allowed ? "ready" : "off");
    })();
    return () => controller.abort();
  }, [identity, enabled, userId, today, zone, privateOwner]);

  return read.identity === identity ? read.value : OFF;
}
