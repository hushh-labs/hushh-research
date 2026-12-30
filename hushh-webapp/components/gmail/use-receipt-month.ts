import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { forgetUnlockedDisplay, useUnlockedDisplay } from "@/lib/cache/use-sealed-display";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { applyAnswers, type ReceiptAnswer, type ReceiptAnswers, type ReceiptAnswerStore } from "@/lib/mail/mail-receipt-answers";
import { addMailboxes, monthStart, type MonthReceipt, type ReceiptMonth, type ReceiptMonthTotal } from "@/lib/mail/mail-receipt-month";
import { MailInboxNotAvailableError, MailInboxService } from "@/lib/services/mail-inbox-service";

export type ReceiptDisplay = { owner: string; key: string };

export type ReceiptMonthState =
  | { status: "loading" | "failed" | "outdated"; start: Date }
  | { status: "ready"; start: Date; month: ReceiptMonthTotal };

/** Always inside the year the agent reads. */
const OLDEST = 11;

/**
 * One month's receipts added up by the owner's agent, with the owner's own answers about the unclear ones.
 * It reads the emails themselves, so a month is asked for once, when it is first shown, and again only when
 * the owner asks. It is kept in memory only.
 */
export function useReceiptMonth(boxes: readonly FollowupMailbox[], open: boolean, store?: ReceiptAnswerStore, display?: ReceiptDisplay) {
  const [result, setResult] = useState<{ boxes: typeof boxes; state: ReceiptMonthState } | null>(null);
  const found = result?.boxes === boxes ? result.state : null;
  const [answers, setAnswers] = useState<ReceiptAnswers>({});
  const [unsaved, setUnsaved] = useState(false);
  /** How many months before this one is shown. */
  const [back, setBack] = useState(0);
  /** Months already read in each mailbox, so going back to one, or switching a mailbox, is instant. */
  const done = useRef(new Map<string, ReceiptMonth>());
  const reading = useRef<AbortController | null>(null);
  /** What the store is known to hold, and the last answer given for each email. */
  const saved = useRef<ReceiptAnswers>({});
  const given = useRef(new Map<string, number>());
  const show = useCallback(async (back: number) => {
    reading.current?.abort();
    const { signal } = (reading.current = new AbortController());
    const start = monthStart(new Date(), -back);
    setBack(back);
    setUnsaved(false);
    setResult({ boxes, state: { status: "loading", start } });
    // A total without one of the mailboxes, or without the owner's answers, would look like the whole of it,
    // so one failure is a failure.
    let next: ReceiptMonthState;
    try {
      const months: Parameters<typeof addMailboxes>[0][number][] = [];
      // One at a time: the agent reads one mailbox at once.
      for (const box of boxes) {
        const key = JSON.stringify([box.account, box.connection, start.getTime()]);
        let month = done.current.get(key);
        if (!month) {
          const [read, answered] = await Promise.all([MailInboxService.receiptsSince(box, start, signal, back ? monthStart(start, 1) : undefined), store?.read(box, signal)]);
          if (signal.aborted) return;
          done.current.set(key, month = read);
          saved.current = { ...saved.current, ...answered };
          setAnswers((now) => ({ ...now, ...answered }));
        }
        months.push({ box, month });
      }
      next = { status: "ready", start, month: addMailboxes(months) };
    } catch (error) {
      next = { status: error instanceof MailInboxNotAvailableError ? "outdated" : "failed", start };
    }
    if (signal.aborted) return;
    setResult({ boxes, state: next });
  }, [boxes, store]);
  const read = useCallback(() => {
    done.current.clear();
    saved.current = {};
    setAnswers({});
    return show(back);
  }, [show, back]);
  /** The mailboxes the total on screen is for. */
  const added = useRef<readonly FollowupMailbox[] | null>(null);
  useEffect(() => {
    if (!open || added.current === boxes) return;
    added.current = boxes;
    void show(back);
  }, [open, boxes, show, back]);
  useEffect(() => () => { reading.current?.abort(); added.current = null; }, []);

  /** Shown at once, and taken back if it could not be saved. Null undoes an answer. */
  const answer = useCallback((row: MonthReceipt, value: ReceiptAnswer | null) => {
    if (!store) return;
    const { source } = row;
    const put = (from: ReceiptAnswers, to: ReceiptAnswer | null): ReceiptAnswers => {
      const { [source]: _old, ...rest } = from;
      return to ? { ...rest, [source]: to } : rest;
    };
    const turn = (given.current.get(source) ?? 0) + 1;
    given.current.set(source, turn);
    setUnsaved(false);
    setAnswers((now) => put(now, value));
    store.save(row.box, source, value).then(
      () => { saved.current = put(saved.current, value); },
      () => {
        if (given.current.get(source) !== turn) return; // A later answer decides what is shown.
        setAnswers((now) => put(now, saved.current[source] ?? null));
        setUnsaved(true);
      },
    );
  }, [store]);

  const state = useMemo<ReceiptMonthState | null>(
    () => (found?.status === "ready" ? { ...found, month: applyAnswers(found.month, answers) } : found), [found, answers]);
  const key = display && open ? `receipt-month:${display.key}:${(state?.start ?? monthStart(new Date(), -back)).getTime()}` : null;
  const copy = useUnlockedDisplay(display?.owner, key, state?.status === "ready" ? state : null);
  useEffect(() => {
    if (key && (state?.status === "failed" || state?.status === "outdated")) forgetUnlockedDisplay(display?.owner, key);
  }, [display?.owner, key, state?.status]);
  const showingSaved = (!state || state.status === "loading") && Boolean(copy?.month.rows.length || copy?.month.net.length);
  return {
    state: showingSaved ? copy : state, showingSaved, read,
    earlier: back < OLDEST ? () => void show(back + 1) : undefined,
    later: back > 0 ? () => void show(back - 1) : undefined,
    answer: store && answer, unsaved,
    /** This month, not one before it. */
    current: back === 0, answers,
  };
}
