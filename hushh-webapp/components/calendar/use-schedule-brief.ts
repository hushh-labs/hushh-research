"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { bookingLocalFields } from "@/lib/calendar/calendar-booking-time";
import { buildBriefInputs, overlapFacts, toBriefItems, type BriefFact, type BriefItem, type BriefInputs } from "@/lib/calendar/calendar-schedule-brief";
import { readScheduleBrief, readScheduleRange } from "@/lib/calendar/calendar-schedule-reads";
import { shiftDate } from "@/lib/calendar/calendar-schedule-model";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";
import { subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

export type BriefState = {
  /** `idle`: nothing real to ask One about. `loading`: One is reading. `ready`: One's verified suggestions. `unavailable`: One could not answer. */
  status: "idle" | "loading" | "ready" | "unavailable";
  items: BriefItem[];
  /** Plain facts from the calendar, shown when One is unavailable and never presented as One's. */
  facts: BriefFact[];
};

const IDLE: BriefState = { status: "idle", items: [], facts: [] };
const TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 24;
const DEBOUNCE_MS = 350;

/** One owner's answers, reused only while exactly the same facts hold. Cleared whenever the session or vault changes. */
const answers = new Map<string, { at: number; items: BriefItem[] }>();
let subscribed = false;
function remember(key: string, items: BriefItem[]) {
  if (!subscribed && typeof window !== "undefined") {
    subscribed = true;
    const clear = () => answers.clear();
    subscribeVaultSessionEpoch(clear); subscribeAuthSessionGeneration(clear);
  }
  while (answers.size >= MAX_ENTRIES) answers.delete(answers.keys().next().value!);
  answers.set(key, { at: Date.now(), items });
}
export function clearScheduleBriefAnswers() { answers.clear(); }

/**
 * One's brief for the day, without ever holding up the schedule. Facts are built from real data,
 * One is asked once for them (and not at all when there is nothing to ask), and its answer is
 * checked before it is shown. An answer is reused only while the same facts hold.
 */
export function useScheduleBrief(inputs: Omit<BriefInputs, "observed"> & {
  enabled: boolean; userId: string; scopeKey: string; tasksKey: string; getIdToken: () => Promise<string>; blockEvents: ReadonlyMap<string, CalendarEventSummary[]>;
  /** False while the tasks, earlier notes or Focus blocks this brief depends on are still being read, so One is asked once, not once per arrival. */
  settled?: boolean;
}): BriefState {
  const { enabled, userId, scopeKey, getIdToken, date, zone, now, privateOwner } = inputs;
  const ready = enabled && inputs.settled !== false;
  const built = useMemo(() => !ready ? null : buildBriefInputs({ ...inputs, observed: inputs.blockEvents }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ready, inputs.events, inputs.openings, inputs.tasks, inputs.prep, inputs.blockEvents, date, zone, Math.floor(now / 60_000), privateOwner]);
  const key = built && !built.empty ? `${userId}:${scopeKey}:${built.fingerprint}` : "";
  const [state, setState] = useState<{ key: string; value: BriefState }>({ key: "", value: IDLE });
  const token = useRef(getIdToken);
  useEffect(() => { token.current = getIdToken; });
  const latest = useRef({ built, now, zone });
  useEffect(() => { latest.current = { built, now, zone }; });

  useEffect(() => {
    if (!key) return;
    const remembered = answers.get(key);
    if (remembered && Date.now() - remembered.at < TTL_MS) { setState({ key, value: { status: "ready", items: remembered.items, facts: [] } }); return; }
    const controller = new AbortController();
    const owner = snapshotValidatedAuthSessionOwner();
    const isCurrent = () => !controller.signal.aborted && (!owner || isValidatedAuthSessionOwnerCurrent(owner));
    const timer = setTimeout(() => {
      const { built: facts, now: clock, zone: timeZone } = latest.current;
      if (!facts) return;
      setState({ key, value: { status: "loading", items: [], facts: [] } });
      void (async () => {
        try {
          const firebaseIdToken = await token.current();
          if (!isCurrent()) return;
          const reply = await readScheduleBrief({ firebaseIdToken, facts: facts.facts, signal: controller.signal, isEffectCurrent: isCurrent });
          if (!isCurrent()) return;
          const items = toBriefItems(reply, facts, { zone: timeZone, now: clock });
          remember(key, items);
          setState({ key, value: { status: "ready", items, facts: [] } });
        } catch {
          if (isCurrent()) setState({ key, value: { status: "unavailable", items: [], facts: [] } });
        }
      })();
    }, DEBOUNCE_MS);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [key]);

  return useMemo(() => {
    const current = state.key === key ? state.value : null;
    if (!key) {
      const facts = enabled ? overlapFacts(inputs.events, now, zone) : [];
      return facts.length ? { status: "loading", items: [], facts } : IDLE;
    }
    if (current?.status === "ready") return current;
    return { status: current?.status ?? "loading", items: [], facts: overlapFacts(inputs.events, now, zone) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, key, enabled, inputs.events, Math.floor(now / 60_000), zone]);
}

/**
 * The calendar around each task's remembered Focus block, so a block that was cancelled or moved is
 * noticed. One bounded range read per set of blocks; blocks it cannot cover stay unchecked.
 */
export function useFocusBlockEvents(params: Parameters<typeof useFocusBlockState>[0]): ReadonlyMap<string, CalendarEventSummary[]> {
  return useFocusBlockState(params).events;
}

/** The same read, and whether it has answered (or has nothing to read). */
export function useFocusBlockState({ enabled, tasks, today, zone, getIdToken, revision, existingRange, rangePending = false }: {
  enabled: boolean; tasks: { id: string; focusBlock?: { start: string; end: string; account: string } }[]; today: string; zone: string; getIdToken: () => Promise<string>; revision: number;
  existingRange?: { start_date: string; end_date: string; time_zone: string; complete: boolean; accounts: { account_id: string; status: string; events: CalendarEventSummary[] }[] } | null;
  /** The Schedule is still reading its own range, which usually covers these blocks, so nothing is read twice. */
  rangePending?: boolean;
}): { events: ReadonlyMap<string, CalendarEventSummary[]>; settled: boolean } {
  const blocks = tasks.filter(task => task.focusBlock && Date.parse(task.focusBlock.end) > Date.now() - 86_400_000);
  const days = blocks.map(task => bookingLocalFields(task.focusBlock!.start, zone).date).filter(day => day >= today && day <= shiftDate(today, 40));
  const start = days.length ? [today, ...days].sort()[0]! : "";
  const end = days.length ? [...days].sort().at(-1)! : "";
  const coveredByExistingRange = Boolean(
    enabled && days.length && existingRange?.complete &&
    existingRange.time_zone === zone &&
    existingRange.start_date <= start && existingRange.end_date >= end,
  );
  const waiting = Boolean(enabled && days.length && rangePending && !coveredByExistingRange);
  const key = enabled && days.length && !coveredByExistingRange && !waiting ? `${zone}:${today}:${revision}:${blocks.map(task => `${task.id}@${task.focusBlock!.start}`).join("|")}` : "";
  const [read, setRead] = useState<{ key: string; events: CalendarEventSummary[]; complete: string[]; start: string; end: string } | null>(null);
  const token = useRef(getIdToken);
  useEffect(() => { token.current = getIdToken; });
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    const owner = snapshotValidatedAuthSessionOwner();
    const isCurrent = () => !controller.signal.aborted && (!owner || isValidatedAuthSessionOwnerCurrent(owner));
    void (async () => {
      try {
        const firebaseIdToken = await token.current();
        const range = await readScheduleRange({ firebaseIdToken, startDate: start, endDate: end, timeZone: zone, signal: controller.signal, isEffectCurrent: isCurrent });
        // An account that could not be read is unknown, never empty: only a complete range may prove a block gone.
        const complete = range.accounts.filter(account => account.status === "complete");
        if (!isCurrent()) return;
        // A read that could not prove anything still settles: the blocks stay unchecked and keep counting as held.
        setRead(range.complete ? { key, start, end, complete: complete.map(account => account.account_id), events: complete.flatMap(account => account.events) } : { key, start, end, complete: [], events: [] });
      } catch { if (isCurrent()) setRead({ key, start, end, complete: [], events: [] }); }
    })();
    return () => controller.abort();
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return useMemo(() => {
    const map = new Map<string, CalendarEventSummary[]>();
    if (coveredByExistingRange && existingRange) {
      const complete = existingRange.accounts.filter(account => account.status === "complete");
      const completeIds = complete.map(account => account.account_id);
      const allEvents = complete.flatMap(account => account.events);
      for (const task of blocks) {
        const day = bookingLocalFields(task.focusBlock!.start, zone).date;
        if (day >= existingRange.start_date && day <= existingRange.end_date && completeIds.includes(task.focusBlock!.account)) {
          map.set(task.id, allEvents);
        }
      }
      return { events: map, settled: true };
    }
    const events = read && read.key === key ? read : null;
    if (!events) return { events: map, settled: !key && !waiting };
    for (const task of blocks) {
      const day = bookingLocalFields(task.focusBlock!.start, zone).date;
      if (day >= events.start && day <= events.end && events.complete.includes(task.focusBlock!.account)) map.set(task.id, events.events);
    }
    return { events: map, settled: true };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read, key, zone, waiting, coveredByExistingRange, existingRange]);
}
