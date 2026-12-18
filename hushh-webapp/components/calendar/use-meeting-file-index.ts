"use client";

import { useEffect, useRef, useState } from "react";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { fileKey, type FileKind } from "@/lib/calendar/calendar-insights-library-model";
import { shiftDate } from "@/lib/calendar/calendar-schedule-model";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { readLibrary } from "./calendar-meeting-files";

/** How many days back the index looks. Older meetings still list; their files are checked when opened. */
export const FILE_INDEX_DAYS = 14;

export type FileIndex = {
  /** Notes and recordings found for recent meetings, by meeting. */
  files: ReadonlyMap<string, readonly FileKind[]>;
  /** `off` when no connected account has already allowed recording and notes access, or a private agent runs the calendar. */
  state: "off" | "loading" | "ready";
};

const OFF: FileIndex = { files: new Map(), state: "off" };

/**
 * Which recent meetings have notes or a recording, read from the same meeting library the files
 * view uses and only for accounts that already allowed that access. It never asks for a new
 * permission and never opens a sign-in: with nothing allowed, or any single day failing, the page
 * simply shows Calendar-only meetings. A day that fails is skipped, not retried in a loop.
 */
export function useMeetingFileIndex({ enabled, userId, accountIds, today, zone, getIdToken }: {
  enabled: boolean; userId: string; accountIds: readonly string[]; today: string; zone: string;
  getIdToken: () => Promise<string>;
}): FileIndex {
  const identity = JSON.stringify([enabled, userId, accountIds, today, zone]);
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
    let allowed = 0;
    const publish = (state: FileIndex["state"]) => {
      if (current()) setRead({ identity, value: { files: new Map(files), state } });
    };
    void (async () => {
      await Promise.all(ids.map(async accountId => {
        for (let back = 0; back < FILE_INDEX_DAYS; back += 1) {
          if (!current()) return;
          try {
            const library = await readLibrary(userId, accountId, shiftDate(today, -back), zone, () => token.current(), controller.signal);
            if (!current()) return;
            if (library.meeting_file_access === "missing") return;
            allowed += 1;
            for (const meeting of library.meetings) {
              const kinds = meeting.artifact_kinds.map((kind): FileKind => kind === "recording" ? "recording" : "notes");
              if (!kinds.length) continue;
              const eventIds = new Set([meeting.id, ...meeting.sources.map(source => source.event_id)]);
              for (const id of eventIds) files.set(fileKey({ account_id: accountId, calendar_id: meeting.calendar_id, id }), kinds);
            }
            publish("loading");
          } catch {
            if (!current()) return;
          }
        }
      }));
      publish(allowed ? "ready" : "off");
    })();
    return () => controller.abort();
  }, [identity, enabled, userId, today, zone]);

  return read.identity === identity ? read.value : OFF;
}
