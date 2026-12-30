import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { forgetUnlockedDisplay, useUnlockedDisplay } from "@/lib/cache/use-sealed-display";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { applyAnswers, type ReceiptAnswers } from "@/lib/mail/mail-receipt-answers";
import { addMailboxes, monthStart, type MonthReceipt, type ReceiptMonth } from "@/lib/mail/mail-receipt-month";
import { categoryOf, EMPTY_NOTES, isFiled, withNote, type ReceiptNoteChange, type ReceiptNotes, type ReceiptNoteStore } from "@/lib/mail/mail-receipt-notes";
import { withAdded, type AddedCost } from "@/lib/mail/mail-receipt-added";
import { findRecurring, RECURRING_MONTHS_BACK, savedNames, type RecurringPayment } from "@/lib/mail/mail-receipt-recurring";
import { MailInboxService } from "@/lib/services/mail-inbox-service";
import type { ReceiptDisplay } from "./use-receipt-month";

export type RecurringState = { status: "loading" | "failed" } | { status: "ready"; found: readonly RecurringPayment[]; /** The ones that may repeat, for the owner to say. */ maybe: readonly RecurringPayment[]; /** The ones the owner said are not recurring. */ removed: readonly RecurringPayment[]; reading: boolean; /** Every receipt of the year, so one from a month close by can be matched. */ rows: readonly MonthReceipt[] };

/** The agent opens a limited number of new emails at once, and Gmail needs room for the Inbox between them. */
const AGAIN_MS = 120_000;
const TRIES = 3;

/**
 * The payments that repeat over the past year. The agent already keeps what it read of each receipt, so this is
 * read once, after the month on screen, and again only while there are receipts it has not read yet.
 */
export function useReceiptRecurring(boxes: readonly FollowupMailbox[], open: boolean, answers: ReceiptAnswers, hidden: readonly string[], bills: readonly AddedCost[], display?: ReceiptDisplay) {
  const [read, setRead] = useState<{ boxes: typeof boxes; months: { box: FollowupMailbox; month: ReceiptMonth }[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const held = useRef(new Map<string, ReceiptMonth>());
  useEffect(() => {
    if (!open) return;
    const stop = new AbortController();
    const { signal } = stop;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const from = monthStart(new Date(), RECURRING_MONTHS_BACK);
    async function look(tries: number, before: number) {
      let left = 0;
      try {
        // One at a time: the agent reads one mailbox at once.
        for (const box of boxes) {
          const known = held.current.get(box.connection);
          const month = known && !known.pending ? known : await MailInboxService.receiptsSince(box, from, signal);
          if (signal.aborted) return;
          held.current.set(box.connection, month);
          left += month.pending ?? 0;
        }
        setFailed(false);
        setRead({ boxes, months: boxes.map((box) => ({ box, month: held.current.get(box.connection)! })) });
      } catch {
        if (signal.aborted) return;
        return setFailed(true);
      }
      const stuck = left < before ? 0 : tries + 1;
      if (left && stuck < TRIES) timer = setTimeout(() => void look(stuck, left), AGAIN_MS);
    }
    void look(0, Infinity);
    return () => { stop.abort(); clearTimeout(timer); };
  }, [boxes, open, attempt]);
  const retry = useCallback(() => { setFailed(false); setAttempt((count) => count + 1); }, []);

  const state = useMemo<RecurringState>(() => {
    if (read?.boxes !== boxes) return { status: failed ? "failed" : "loading" };
    const month = applyAnswers(addMailboxes(read.months), answers);
    const all = withAdded(findRecurring(month, new Date()), bills, new Date());
    const off = (payment: RecurringPayment) => (payment.key === payment.added?.bill.patternKey ? payment.added.bill.status === "stopped" : savedNames(payment).some((name) => hidden.includes(name)));
    const on = all.filter((payment) => !off(payment));
    return { status: "ready", found: on.filter(({ maybe }) => !maybe), maybe: on.filter(({ maybe }) => maybe), removed: all.filter(off), reading: Boolean(month.pending), rows: month.rows };
  }, [read, boxes, failed, answers, hidden, bills]);
  const key = display ? `receipt-year:${display.key}:${monthStart(new Date()).getTime()}` : null;
  const copy = useUnlockedDisplay(display?.owner, key, state.status === "ready" ? state : null);
  useEffect(() => {
    if (key && state.status === "failed") forgetUnlockedDisplay(display?.owner, key);
  }, [display?.owner, key, state.status]);
  const showingSaved = state.status === "loading" && Boolean(copy?.found.length || copy?.maybe.length || copy?.removed.length);
  return { state: showingSaved && copy ? copy : state, showingSaved, retry };
}

/** The owner's own choices about their receipts, over every mailbox on screen. Shown at once, and taken back if not saved. */
export function useReceiptNotes(boxes: readonly FollowupMailbox[], open: boolean, store?: ReceiptNoteStore) {
  const [failed, setFailed] = useState(false);
  const [held, setHeld] = useState<ReadonlyMap<string, ReceiptNotes>>(new Map());
  useEffect(() => {
    if (!open || !store) return;
    let stopped = false;
    setFailed(false);
    for (const box of boxes) {
      store.read(box).then((notes) => { if (!stopped) setHeld((now) => new Map(now).set(box.connection, notes)); }, () => { if (!stopped) setFailed(true); });
    }
    return () => { stopped = true; };
  }, [boxes, open, store]);
  const of = useCallback((box: FollowupMailbox) => held.get(box.connection), [held]);
  const change = useCallback(async (box: FollowupMailbox, next: ReceiptNoteChange) => {
    if (!store) throw new Error("Unlock your vault to save this.");
    const { categories: before, bills: billsBefore } = held.get(box.connection) ?? EMPTY_NOTES;
    setHeld((now) => new Map(now).set(box.connection, withNote(now.get(box.connection) ?? EMPTY_NOTES, next)));
    try {
      await store.save(box, next);
    } catch {
      // Only this change is taken back. Another one may have been made meanwhile.
      setHeld((now) => {
        const notes = now.get(box.connection) ?? EMPTY_NOTES;
        if (next.kind === "bill") {
          const old = billsBefore.find(({ id }) => id === next.bill.id);
          return new Map(now).set(box.connection, old ? withNote(notes, { kind: "bill", bill: old }) : { ...notes, bills: notes.bills.filter(({ id }) => id !== next.bill.id) });
        }
        return new Map(now).set(box.connection, next.kind === "category" ? { ...notes, categories: before } : withNote(notes, { ...next, on: !next.on }));
      });
      throw new Error("That didn’t save. Try again.");
    }
  }, [held, store]);
  /** Kept with the newest payment's mailbox. A later one can be in another, so putting it back looks in all of them. */
  const setRecurring = useCallback(async (payment: RecurringPayment, on: boolean) => {
    const { key, payments } = payment;
    if (!on) {
      if (payments[0]) await change(payments[0].box, { kind: "hidden", key, on: true });
      return;
    }
    await Promise.all(boxes.flatMap((box) => savedNames(payment).filter((name) => held.get(box.connection)?.hidden.includes(name))
      .map((name) => change(box, { kind: "hidden", key: name, on: false }))));
  }, [boxes, held, change]);
  /** The owner looked at something worth checking, and it is fine. It can be about several mailboxes, so taking it back looks in all of them. */
  const settle = useCallback(async (id: string, box: FollowupMailbox, fine: boolean) => {
    const from = fine ? [box] : boxes.filter((each) => held.get(each.connection)?.hidden.includes(id));
    await Promise.all(from.map((each) => change(each, { kind: "hidden", key: id, on: fine })));
  }, [boxes, held, change]);
  const hidden = useMemo(() => boxes.flatMap((box) => held.get(box.connection)?.hidden ?? []), [boxes, held]);
  const bills = useMemo<AddedCost[]>(() => boxes.flatMap((box) => (held.get(box.connection)?.bills ?? []).map((bill) => ({ bill, box }))), [boxes, held]);
  /** Nothing can be changed until what was saved is known. */
  const ready = Boolean(store) && boxes.every((box) => held.has(box.connection));
  const about = useCallback((row: Pick<MonthReceipt, "box" | "shop" | "thread_ref">) => {
    const notes = of(row.box) ?? EMPTY_NOTES;
    return { category: categoryOf(notes, row), filed: isFiled(notes, row), own: notes.categories?.custom_categories ?? [] };
  }, [of]);
  return { ready, failed, hidden, bills, about, change, setRecurring, settle };
}
export type ReceiptNotesState = ReturnType<typeof useReceiptNotes>;
