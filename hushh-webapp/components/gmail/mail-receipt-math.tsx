"use client";

import { useRef, useState } from "react";

import { ArrowLeft, Check, ChevronDown, X } from "@/components/icons";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { answerSame } from "@/lib/mail/mail-receipt-added";
import type { ReceiptAnswer } from "@/lib/mail/mail-receipt-answers";
import { formatMailTime } from "@/lib/mail/mail-overview-copy";
import { receiptMath, receiptSorts, signedMoney, sortReceipts, whyNotCounted, type MonthReceipt, type ReceiptMonthTotal, type ReceiptSort } from "@/lib/mail/mail-receipt-month";
import { BriefDialog } from "./mail-brief-menu";
import styles from "./mail-inbox.module.css";
import search from "./mail-search.module.css";
import { MailReceiptActions } from "./mail-receipt-actions";
import { MailReceiptChoice } from "./mail-receipt-choice";
import { MailThread } from "./mail-thread";
import workspace from "./mail-workspace.module.css";
import type { ReceiptNotesState } from "./use-receipt-recurring";

/** How the month's total was reached: the sum, the emails in it, and the ones left out. */
export function MailReceiptMath({ title, month, notes, unsaved, onAnswer, onAdded, onClose }: {
  title: string;
  month: ReceiptMonthTotal;
  notes: ReceiptNotesState;
  /** The last answer could not be saved, and was taken back. */
  unsaved: boolean;
  /** Without it the owner's answers cannot be kept, so they are not asked. */
  onAnswer?: (row: MonthReceipt, answer: ReceiptAnswer | null) => void;
  /** Opens a cost the owner added, which has no email. */
  onAdded: (key: string) => void;
  onClose: () => void;
}) {
  const [reading, setReading] = useState<MonthReceipt | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const [sort, setSort] = useState<ReceiptSort>("most");
  const rows = sortReceipts(month, sort);
  // What needs an answer comes first.
  const lists = [
    ["Unclear, not counted", rows.filter((row) => row.not_counted && !row.answer)],
    ["Counted", rows.filter((row) => !row.not_counted)],
    ["Left out by you", rows.filter((row) => row.answer === "left_out")],
  ] as const;
  const total = month.net.map(signedMoney).join(", ") || signedMoney({ currency: "$", minor: 0 });
  const [said, setSaid] = useState<string | null>(null);
  const chosen = receiptSorts.find(({ key }) => key === sort)!;
  /** Back to the same row, in the same order. */
  function back() {
    const from = reading?.source;
    setReading(null);
    requestAnimationFrame(() => {
      const row = [...(list.current?.querySelectorAll<HTMLElement>("button[data-source]") ?? [])].find((button) => button.dataset.source === from);
      row?.scrollIntoView({ block: "center" });
      row?.focus({ preventScroll: true });
    });
  }
  /** The row moves, so the next question gets the keyboard, or the row's own when an answer is taken back. */
  function answer(row: MonthReceipt, given: ReceiptAnswer | null) {
    onAnswer?.(row, given);
    setSaid(given ? (given.paid ? "Added." : "Left out.") : "Undone.");
    setReading(null);
    requestAnimationFrame(() => {
      const own = given ? null : [...(list.current?.querySelectorAll<HTMLElement>("li") ?? [])].find((item) => item.dataset.row === row.source);
      const next = (own ?? list.current)?.querySelector<HTMLElement>("[data-choice]");
      (next ?? list.current?.querySelector<HTMLElement>("[data-total]"))?.focus();
    });
  }
  /** One payment told of twice, or two of the same price. */
  function same(row: MonthReceipt, yes: boolean) {
    const cost = notes.bills.find(({ bill }) => bill.patternKey === row.added!.key);
    if (cost) void notes.change(cost.box, { kind: "bill", bill: answerSame(cost.bill, row.added!.maybe!, yes) }).catch((error: Error) => toast.error(error.message));
  }
  const choice = (row: MonthReceipt) => row.added?.maybe ? (
    <div className={styles.choice} role="group" aria-label={`${row.shop} and ${row.added.maybe}`}>
      <button type="button" data-choice="paid" onClick={() => same(row, true)}><Check aria-hidden="true" />Same payment</button>
      <button type="button" data-choice="not" onClick={() => same(row, false)}><X aria-hidden="true" />Count both</button>
    </div>
  ) : onAnswer && row.not_counted && !row.answer
    ? <MailReceiptChoice row={row} currency={month.net[0]?.currency ?? "USD"} onAnswer={(given) => answer(row, given)} /> : null;
  return (
    <BriefDialog open onOpenChange={(next) => { if (!next) onClose(); }} title={title} className={styles.mathWindow}>
      {reading ? (
        <>
          <button type="button" autoFocus className={`${styles.link} ${styles.mathBack}`} onClick={back}><ArrowLeft size={16} aria-hidden="true" />Back to the math</button>
          <MailReceiptActions row={reading} notes={notes} onRemove={onAnswer && !reading.not_counted ? () => answer(reading, { paid: false, money: null, at: reading.received_at }) : undefined} />
          <MailThread box={reading.box} source={reading.source} subject={reading.subject} sender={reading.sender} receivedAt={reading.received_at} keepOpen />
          {choice(reading)}
        </>
      ) : null}
      <p role="status" className="sr-only">{said && !unsaved ? `${said} Total ${total}` : ""}</p>
      {unsaved ? <p role="alert" className={styles.unsaved}>That didn’t save. Try again.</p> : null}
      <div ref={list} hidden={reading !== null}>
      <dl className={styles.math} aria-label="How it adds up">
        {receiptMath(month).map(({ label, amount, total }) => (
          <div key={`${label} ${amount}`} data-total={total || undefined} tabIndex={total ? -1 : undefined}><dt>{label}</dt><dd>{amount}</dd></div>
        ))}
      </dl>
      {rows.length > 1 ? (
        <div className={search.filters}>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label={`Sort: ${chosen.label}. Change`}><span>{chosen.label}</span><ChevronDown aria-hidden="true" /></button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" sideOffset={6} className={`${workspace.typography} ${workspace.portal} ${search.times}`}>
              {receiptSorts.map(({ key, label }) => (
                <DropdownMenuItem key={key} aria-current={key === sort || undefined} onSelect={() => setSort(key)}>
                  <span className="flex-1">{label}</span>{key === sort ? <Check aria-hidden="true" className="size-4" /> : null}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ) : null}
      {lists.map(([name, receipts]) => receipts.length ? (
        <section key={name} className={styles.mathList}>
          <h3>{name}</h3>
          <ul aria-label={name} className={styles.snoozed}>
            {receipts.map((row) => (
              <li key={row.source} data-row={row.source}>
                <button type="button" data-source={row.source} onClick={() => (row.added ? onAdded(row.added.key) : setReading(row))}>
                  <b>{row.shop || "Unknown sender"}</b>
                  <small>{row.added ? [formatMailTime(row.received_at), row.added.maybe ? `May be your ${row.added.maybe} receipt` : "Added by you"].join(" · ") : [formatMailTime(row.received_at), row.answer === "paid" ? "Added by you" : row.answer ? null : whyNotCounted(row), row.refund ? "Refund" : null, notes.about(row).category, notes.about(row).filed ? "Filed" : null, row.emails > 1 ? `${row.emails} emails, counted once` : null, row.subject.trim() || "No subject"].filter(Boolean).join(" · ")}</small>
                </button>
                {row.money ? <span>{signedMoney(row.money)}</span> : null}
                {row.answer && onAnswer ? <button type="button" className={styles.link} aria-label={`Undo, ${row.shop || "Unknown sender"}`} onClick={() => answer(row, null)}>Undo</button> : null}
                {choice(row)}
              </li>
            ))}
          </ul>
        </section>
      ) : null)}
      </div>
    </BriefDialog>
  );
}
