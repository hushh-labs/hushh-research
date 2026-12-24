"use client";

import { useRef, useState } from "react";

import { ArrowLeft, ArrowUp } from "@/components/icons";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import type { MonthReceipt } from "@/lib/mail/mail-receipt-month";
import { signedMoney } from "@/lib/mail/mail-receipt-month";
import { formatMailTime } from "@/lib/mail/mail-overview-copy";
import { everyLabel, shortDay, whenCopy, type RecurringPayment } from "@/lib/mail/mail-receipt-recurring";
import { isoDate } from "@/lib/mail/receipt-cadence";
import { priceRiseSentence } from "@/lib/mail/receipt-price-rise";
import { BriefDialog } from "./mail-brief-menu";
import styles from "./mail-inbox.module.css";
import { MailReceiptActions } from "./mail-receipt-actions";
import { MailThread } from "./mail-thread";
import type { ReceiptNotesState, RecurringState } from "./use-receipt-recurring";

const upLabel = ({ up, rise }: RecurringPayment) => up && `Up ${signedMoney(up)} from last time${rise ? `, ${rise.percent}% over the usual` : ""}`;

/** The payments that keep coming back. Found by rules in the receipts One already reads, and opened from the month's total. */
export function MailReceiptRecurring({ state, notes, onRetry, onClose }: { state: RecurringState; notes: ReceiptNotesState; onRetry: () => void; onClose: () => void }) {
  const [chosen, setChosen] = useState<string | null>(null);
  const [reading, setReading] = useState<MonthReceipt | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const now = new Date();
  const ready = state.status === "ready" ? state : null;
  const payments = [...(ready?.found ?? []), ...(ready?.removed ?? [])];
  const opened = payments.find(({ key }) => key === chosen);
  /** Back to the row that was pressed. */
  function back() {
    const from = chosen;
    setChosen(null);
    requestAnimationFrame(() => {
      const row = [...(list.current?.querySelectorAll<HTMLElement>("button[data-payment]") ?? [])].find((button) => button.dataset.payment === from);
      row?.scrollIntoView({ block: "center" });
      row?.focus({ preventScroll: true });
    });
  }
  const mark = (payment: RecurringPayment, on: boolean) =>
    void notes.setRecurring(payment, on).catch((error: Error) => toast.error(error.message));
  const lists = [["Recurring payments", ready?.found ?? []], ["Not recurring", ready?.removed ?? []]] as const;
  return (
    <BriefDialog open onOpenChange={(next) => { if (!next) onClose(); }} title={opened ? opened.shop : "Recurring costs"} className={styles.mathWindow}>
      {opened && reading ? (
        <>
          <button type="button" autoFocus className={`${styles.link} ${styles.mathBack}`} onClick={() => setReading(null)}><ArrowLeft size={16} aria-hidden="true" />Back to {opened.shop}</button>
          <MailReceiptActions row={reading} notes={notes} />
          <MailThread box={reading.box} source={reading.source} subject={reading.subject} sender={reading.sender} receivedAt={reading.received_at} keepOpen />
        </>
      ) : opened ? (
        <OnePayment payment={opened} now={now} onBack={back} onRead={setReading}
          onStop={notes.ready && ready!.found.includes(opened) ? () => { mark(opened, false); back(); } : undefined} />
      ) : null}
      <div ref={list} hidden={Boolean(opened)}>
        <p role="status" className={styles.recurringNote}>
          {state.status === "loading" ? "Checking the past year of receipts…"
            : state.status === "failed" ? "Couldn’t check your receipts."
            : ready!.reading ? "Still reading older receipts, so some may be missing."
            : ready!.found.length ? "Found in the past year of receipts." : "Nothing repeats in the past year of receipts."}
        </p>
        {state.status === "failed" ? <button type="button" className={`${styles.link} ${styles.mathBack}`} onClick={onRetry}>Try again</button> : null}
        {lists.map(([name, rows], removed) => rows.length ? (
          <section key={name} className={styles.mathList}>
            {removed ? <h3>{name}</h3> : null}
            <ul aria-label={name} className={styles.snoozed}>
              {rows.map((payment) => (
                <li key={payment.key}>
                  <button type="button" data-payment={payment.key} onClick={() => setChosen(payment.key)}>
                    <b>{payment.shop}</b>
                    <small>{whenCopy(payment, now)}</small>
                  </button>
                  {removed ? (
                    <button type="button" className={styles.link} disabled={!notes.ready} aria-label={`Undo, ${payment.shop}`} onClick={() => mark(payment, true)}>Undo</button>
                  ) : (
                    <span className={styles.recurringAmount}>
                      {signedMoney(payment.last)}
                      {payment.up ? <small data-big={payment.rise ? "" : undefined} title={upLabel(payment)!}><ArrowUp aria-hidden="true" /><span className="sr-only">Up </span>{signedMoney(payment.up)}</small> : null}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ) : null)}
      </div>
    </BriefDialog>
  );
}

function OnePayment({ payment, now, onBack, onRead, onStop }: {
  payment: RecurringPayment;
  now: Date;
  onBack: () => void;
  onRead: (row: MonthReceipt) => void;
  /** Missing until the owner's choices are known, and for one already taken off. */
  onStop?: () => void;
}) {
  const { shop, every, last, nextOn, rise, up, payments } = payment;
  return (
    <>
      <button type="button" autoFocus className={`${styles.link} ${styles.mathBack}`} onClick={onBack}><ArrowLeft size={16} aria-hidden="true" />Back to recurring costs</button>
      <dl className={styles.math} aria-label="How it repeats">
        <div><dt>{everyLabel[every]}</dt><dd>{signedMoney(last)}</dd></div>
        <div><dt>{nextOn < isoDate(now) ? "Expected around" : "Next around"}</dt><dd>{shortDay(nextOn)}</dd></div>
      </dl>
      {rise ? <p className={styles.recurringRise}>{priceRiseSentence(shop, rise)}</p> : up ? <p className={styles.recurringNote}>{upLabel(payment)}.</p> : null}
      <section className={styles.mathList}>
        <h3>Past payments</h3>
        <ul aria-label="Past payments" className={styles.snoozed}>
          {payments.map((row) => (
            <li key={row.source}>
              <button type="button" onClick={() => onRead(row)}><b>{formatMailTime(row.received_at)}</b><small>{row.subject.trim() || "No subject"}</small></button>
              <span>{signedMoney(row.money)}</span>
            </li>
          ))}
        </ul>
      </section>
      <p className={styles.recurringNote}>To cancel, ask One for the link.</p>
      {onStop ? <button type="button" className={`${styles.link} ${styles.mathBack}`} onClick={onStop}>Not recurring</button> : null}
    </>
  );
}
