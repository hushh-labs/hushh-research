"use client";

import { useEffect, useRef, useState } from "react";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { readMeetingWorkspace, type MeetingWorkspace, type WorkspaceOccurrence } from "@/lib/calendar/calendar-schedule-reads";
import { occurrenceKey } from "@/lib/calendar/calendar-schedule-model";
import { readLibrary, meetingFor } from "./calendar-meeting-files";
import { knownConnectorCustody } from "@/lib/one/connector-custody";
import { subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

export type NotesState = { status: "idle" | "loading" | "ready" | "unavailable"; workspace: MeetingWorkspace | null };
const IDLE: NotesState = { status: "idle", workspace: null };
/** Note text is reused only briefly, so a file that changed or was un-shared is not shown for long. */
const TTL_MS = 3 * 60_000;
const MAX_ENTRIES = 24;

/** Read notes are reused only for the same owner, occurrence and comparison, and dropped when the session or vault changes. */
const held = new Map<string, { at: number; value: MeetingWorkspace }>();
let subscribed = false;
function remember(key: string, value: MeetingWorkspace) {
  if (!subscribed && typeof window !== "undefined") {
    subscribed = true;
    const clear = () => held.clear();
    subscribeVaultSessionEpoch(clear); subscribeAuthSessionGeneration(clear);
  }
  while (held.size >= MAX_ENTRIES) held.delete(held.keys().next().value!);
  held.set(key, { at: Date.now(), value });
}

/**
 * The exact occurrence's notes, read once, with One's cited findings. One reads only that occurrence
 * and at most two earlier ones of the same series. It never blocks the files: if One cannot answer,
 * the original notes still arrive and the findings are marked unavailable rather than guessed.
 */
export function useMeetingNotes({ enabled, userId, accountId, current, earlier, known, getIdToken }: {
  enabled: boolean; userId: string; accountId: string;
  current: { event: WorkspaceOccurrence["event"]; date: string; timeZone: string };
  earlier: { event: WorkspaceOccurrence["event"]; date: string; timeZone: string }[];
  known: { ref: string; text: string }[];
  getIdToken: () => Promise<string>;
}): NotesState {
  const key = enabled && current.event.id ? `${userId}:${accountId}:${occurrenceKey(current.event)}:${current.date}:${current.timeZone}:${earlier.map(item => occurrenceKey(item.event)).join("|")}` : "";
  const [state, setState] = useState<{ key: string; value: NotesState }>({ key: "", value: IDLE });
  const latest = useRef({ current, earlier, known, getIdToken });
  useEffect(() => { latest.current = { current, earlier, known, getIdToken }; });
  useEffect(() => {
    if (!key) return;
    const reused = held.get(key);
    if (reused && Date.now() - reused.at < TTL_MS) { setState({ key, value: { status: "ready", workspace: reused.value } }); return; }
    const controller = new AbortController();
    const owner = snapshotValidatedAuthSessionOwner();
    const isCurrent = () => !controller.signal.aborted && (!owner || isValidatedAuthSessionOwnerCurrent(owner));
    setState({ key, value: { status: "loading", workspace: null } });
    void (async () => {
      try {
        const { current: now, earlier: before, known: tracked, getIdToken: token } = latest.current;
        const firebaseIdToken = await token();
        if (!isCurrent()) return;
        const asOccurrence = (item: { event: WorkspaceOccurrence["event"]; date: string; timeZone: string }): WorkspaceOccurrence => ({ event: item.event, date: item.date, timeZone: item.timeZone, accountId });
        let target = asOccurrence(now);
        if (knownConnectorCustody(userId) !== true) {
          // The shared hub names a meeting by its exact occurrence and grant, from the same library the files use.
          const library = await readLibrary(userId, accountId, now.date, now.timeZone, token, controller.signal);
          const meeting = meetingFor(library, now.event);
          if (!isCurrent()) return;
          if (!meeting) { setState({ key, value: { status: "ready", workspace: null } }); return; }
          target = { ...target, occurrenceId: meeting.occurrence_id, expectedGrant: meeting.grant_id };
        }
        const workspace = await readMeetingWorkspace({ firebaseIdToken, current: target, earlier: before.map(asOccurrence), known: tracked, signal: controller.signal, isEffectCurrent: isCurrent });
        if (!isCurrent()) return;
        remember(key, workspace);
        setState({ key, value: { status: "ready", workspace } });
      } catch {
        if (isCurrent()) setState({ key, value: { status: "unavailable", workspace: null } });
      }
    })();
    return () => controller.abort();
  }, [key, userId, accountId]);
  return key && state.key === key ? state.value : key ? { status: "loading", workspace: null } : IDLE;
}
