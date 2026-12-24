import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { applyAnswers, type ReceiptAnswers } from "@/lib/mail/mail-receipt-answers";
import { addMailboxes, monthStart, type MonthReceipt, type ReceiptMonth } from "@/lib/mail/mail-receipt-month";
import { categoryOf, EMPTY_NOTES, isFiled, withNote, type ReceiptNoteChange, type ReceiptNotes, type ReceiptNoteStore } from "@/lib/mail/mail-receipt-notes";
import { findRecurring, RECURRING_MONTHS_BACK, type RecurringPayment } from "@/lib/mail/mail-receipt-recurring";
import { MailInboxService } from "@/lib/services/mail-inbox-service";

export type RecurringState = { status: "loading" | "failed" } | { status: "ready"; found: readonly RecurringPayment[]; /** The ones the owner said are not recurring. */ removed: readonly RecurringPayment[]; reading: boolean };

/** The agent opens a limited number of new emails at once, and Gmail needs room for the Inbox between them. */
const AGAIN_MS = 120_000;
const TRIES = 3;

/**
 * The payments that repeat over the past year. The agent already keeps what it read of each receipt, so this is
 * read once, after the month on screen, and again only while there are receipts it has not read yet.
 */
export function useReceiptRecurring(boxes: readonly FollowupMailbox[], open: boolean, answers: ReceiptAnswers, hidden: readonly string[]) {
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
          if (!known || known.pending) held.current.set(box.connection, await MailInboxService.receiptsSince(box, from, signal));
          if (signal.aborted) return;
          left += held.current.get(box.connection)!.pending ?? 0;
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
    const all = findRecurring(month, new Date());
    return { status: "ready", found: all.filter(({ key }) => !hidden.includes(key)), removed: all.filter(({ key }) => hidden.includes(key)), reading: Boolean(month.pending) };
  }, [read, boxes, failed, answers, hidden]);
  return { state, retry };
}

/** The owner's own choices about their receipts, over every mailbox on screen. Shown at once, and taken back if not saved. */
export function useReceiptNotes(boxes: readonly FollowupMailbox[], open: boolean, store?: ReceiptNoteStore) {
  const [held, setHeld] = useState<ReadonlyMap<string, ReceiptNotes>>(new Map());
  useEffect(() => {
    if (!open || !store) return;
    let stopped = false;
    for (const box of boxes) {
      store.read(box).then((notes) => { if (!stopped) setHeld((now) => new Map(now).set(box.connection, notes)); }, () => undefined);
    }
    return () => { stopped = true; };
  }, [boxes, open, store]);
  const of = useCallback((box: FollowupMailbox) => held.get(box.connection), [held]);
  const change = useCallback(async (box: FollowupMailbox, next: ReceiptNoteChange) => {
    if (!store) throw new Error("Unlock your vault to save this.");
    const before = held.get(box.connection)?.categories ?? null;
    setHeld((now) => new Map(now).set(box.connection, withNote(now.get(box.connection) ?? EMPTY_NOTES, next)));
    try {
      await store.save(box, next);
    } catch {
      // Only this change is taken back. Another one may have been made meanwhile.
      setHeld((now) => {
        const notes = now.get(box.connection) ?? EMPTY_NOTES;
        return new Map(now).set(box.connection, next.kind === "category" ? { ...notes, categories: before } : withNote(notes, { ...next, on: !next.on }));
      });
      throw new Error("That didn’t save. Try again.");
    }
  }, [held, store]);
  /** Kept with the newest payment's mailbox. A later one can be in another, so putting it back looks in all of them. */
  const setRecurring = useCallback(async ({ key, payments }: RecurringPayment, on: boolean) => {
    const where = on ? boxes.filter((box) => held.get(box.connection)?.hidden.includes(key)) : [payments[0]!.box];
    await Promise.all(where.map((box) => change(box, { kind: "hidden", key, on: !on })));
  }, [boxes, held, change]);
  const hidden = useMemo(() => boxes.flatMap((box) => held.get(box.connection)?.hidden ?? []), [boxes, held]);
  /** Nothing can be changed until what was saved is known. */
  const ready = Boolean(store) && boxes.every((box) => held.has(box.connection));
  const about = useCallback((row: Pick<MonthReceipt, "box" | "shop" | "thread_ref">) => {
    const notes = of(row.box) ?? EMPTY_NOTES;
    return { category: categoryOf(notes, row), filed: isFiled(notes, row), own: notes.categories?.custom_categories ?? [] };
  }, [of]);
  return { ready, hidden, about, change, setRecurring };
}
export type ReceiptNotesState = ReturnType<typeof useReceiptNotes>;
