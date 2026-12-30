"use client";

import { useRef, useState, type FormEvent, type ReactNode } from "react";

import { ArrowLeft, ArrowUp, Bell, Check, Plus, X } from "@/components/icons";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { datedBill, detectedBill, editCost, newCost, reminderChoices, removeCost, repeatsBill, type CostInput } from "@/lib/mail/mail-receipt-added";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import type { MonthReceipt } from "@/lib/mail/mail-receipt-month";
import { signedMoney } from "@/lib/mail/mail-receipt-month";
import { formatMailTime } from "@/lib/mail/mail-overview-copy";
import { DUE_DAYS, dueSoon, eachMonth, nextCost, recurringChecks, sumCopy, type RecurringCheck } from "@/lib/mail/mail-receipt-checks";
import { everyLabel, shortDay, whenCopy, type RecurringPayment } from "@/lib/mail/mail-receipt-recurring";
import { isoDate } from "@/lib/mail/receipt-cadence";
import { priceRiseSentence } from "@/lib/mail/receipt-price-rise";
import { BriefDialog } from "./mail-brief-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import search from "./mail-search.module.css";
import workspace from "./mail-workspace.module.css";
import styles from "./mail-inbox.module.css";
import lines from "./mail-receipt-checks.module.css";
import { MailCostForm } from "./mail-cost-form";
import { MailReceiptActions } from "./mail-receipt-actions";
import { MailThread } from "./mail-thread";
import type { ReceiptNotesState, RecurringState } from "./use-receipt-recurring";

const upLabel = ({ up, rise }: RecurringPayment) => up && `Up ${signedMoney(up)} from last time${rise ? `, ${rise.percent}% over the usual` : ""}`;

/** The one reminder a payment can have, kept with the others on the Overview. */
export type RecurringReminders = {
  of: (payment: RecurringPayment, box: FollowupMailbox) => Date | null;
  /** Null takes it away. `on` is the payment it is about. */
  set: (payment: RecurringPayment, box: FollowupMailbox, on: string, at: Date | null) => Promise<void>;
};
const boxOf = ({ payments, added }: RecurringPayment) => (payments[0]?.box ?? added!.box);

/** The payments that keep coming back. Found by rules in the receipts One already reads, and opened from the month's total. */
export function MailReceiptRecurring({ state, displayOnly, notes, box, currency, reminders, first = null, onRetry, onClose }: {
  state: RecurringState;
  displayOnly?: boolean;
  notes: ReceiptNotesState;
  /** Where a new cost is kept, and the currency it starts with. */
  box: FollowupMailbox;
  currency: string;
  reminders?: RecurringReminders;
  /** The payment to open at once. */
  first?: string | null;
  onRetry: () => void;
  onClose: () => void;
}) {
  const [chosen, setChosen] = useState<string | null>(first);
  const [form, setForm] = useState<"add" | "edit" | null>(null);
  const [reading, setReading] = useState<MonthReceipt | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const now = new Date();
  const ready = state.status === "ready" ? state : null;
  const maybe = ready?.maybe ?? [];
  const payments = [...(ready?.found ?? []), ...maybe, ...(ready?.removed ?? [])];
  const opened = displayOnly ? undefined : payments.find(({ key, added }) => chosen !== null && (key === chosen || added?.bill.patternKey === chosen));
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
  const told = (saving: Promise<unknown>) => void saving.catch((error: Error) => toast.error(error.message));
  const own = ({ key, added }: RecurringPayment) => (added?.bill.patternKey === key ? added : null);
  function mark(payment: RecurringPayment, on: boolean) {
    const cost = own(payment);
    told(cost ? notes.change(cost.box, { kind: "bill", bill: on ? { ...cost.bill, status: "tracking" } : removeCost(cost.bill, now) }) : notes.setRecurring(payment, on));
    if (!on && reminders?.of(payment, boxOf(payment))) told(reminders.set(payment, boxOf(payment), payment.nextOn, null));
  }
  function saveCost(input: CostInput) {
    const cost = opened?.added;
    told(notes.change(cost?.box ?? box, { kind: "bill", bill: cost ? editCost(cost.bill, input, now) : newCost(input, now, crypto.randomUUID()) }));
    setForm(null);
  }
  function setDate(payment: RecurringPayment, on: string) {
    const held = detectedBill(payment, notes.bills);
    told(notes.change(held?.box ?? boxOf(payment), { kind: "bill", bill: datedBill(payment, on, held?.bill, now, crypto.randomUUID()) }));
  }
  /** The row moves, so the next question gets the keyboard, or the list when there is none. */
  function answer(payment: RecurringPayment, yes: boolean) {
    told(yes ? notes.change(boxOf(payment), { kind: "bill", bill: repeatsBill(payment, now, crypto.randomUUID()) }) : notes.setRecurring(payment, false));
    setChosen(null);
    requestAnimationFrame(() => (list.current?.querySelector<HTMLElement>("[data-choice]") ?? list.current?.querySelector<HTMLElement>("button"))?.focus());
  }
  const choice = (payment: RecurringPayment) => payment.maybe && notes.ready && maybe.includes(payment) ? (
    <div className={styles.choice} role="group" aria-label={`Does ${payment.shop} repeat?`}>
      <button type="button" data-choice="paid" onClick={() => answer(payment, true)}><Check aria-hidden="true" />Yes, it repeats</button>
      <button type="button" data-choice="not" onClick={() => answer(payment, false)}><X aria-hidden="true" />No</button>
    </div>
  ) : null;
  const lists = [["Recurring payments", ready?.found ?? []], ["Not recurring", ready?.removed ?? []]] as const;
  const due = ready ? dueSoon(ready.found, ready.rows, now) : [];
  const all = ready ? recurringChecks(ready.found, ready.rows, now) : [];
  // Until the owner's choices are known, one they settled would be asked again.
  const checks = notes.ready ? all.filter(({ id }) => !notes.hidden.includes(id)) : [];
  const settled = notes.ready ? all.filter(({ id }) => notes.hidden.includes(id)) : [];
  /** The row moves, so the next one gets the keyboard, or the list when there is none. */
  function settle(check: RecurringCheck, fine: boolean) {
    told(notes.settle(check.id, boxOf(check.payments[0]!), fine));
    requestAnimationFrame(() => (list.current?.querySelector<HTMLElement>("[data-check]") ?? list.current?.querySelector<HTMLElement>("button"))?.focus());
  }
  /** Only a list or an email needs the tall window. A form or a short message is as tall as it is. */
  const tall = !form && (state.status === "loading" || payments.length > 0);
  // A refund is never a repeating payment, so nothing is asked about it.
  const unclear = ready?.rows.filter((row) => row.not_counted && !row.refund && !row.answer).length ?? 0;
  return (
    <BriefDialog open onOpenChange={(next) => { if (!next) onClose(); }} title={form === "add" ? "Add a cost" : opened ? opened.shop : "Recurring costs"} className={tall ? styles.mathWindow : undefined}>
      {form ? (
        <MailCostForm currency={currency} onSave={saveCost} onCancel={() => setForm(null)}
          start={form === "edit" && opened?.added ? { name: opened.added.bill.name, money: { currency: opened.added.bill.currency, minor: opened.added.bill.agreedMinor! }, every: opened.added.bill.frequency, on: opened.added.bill.nextOn! } : undefined} />
      ) : opened && reading ? (
        <>
          <button type="button" autoFocus className={`${styles.link} ${styles.mathBack}`} onClick={() => setReading(null)}><ArrowLeft size={16} aria-hidden="true" />Back to {opened.shop}</button>
          <MailReceiptActions row={reading} notes={notes} />
          <MailThread box={reading.box} source={reading.source} subject={reading.subject} sender={reading.sender} receivedAt={reading.received_at} keepOpen />
        </>
      ) : opened ? (
        <OnePayment payment={opened} now={now} mine={Boolean(own(opened))} reminders={reminders} onBack={back} onRead={setReading}
          onEdit={notes.ready && opened.added?.bill.status === "tracking" ? () => setForm("edit") : undefined} onDate={notes.ready && !own(opened) ? (on) => setDate(opened, on) : undefined}
          choice={choice(opened)} onStop={notes.ready && ready!.found.includes(opened) ? () => { mark(opened, false); back(); } : undefined} />
      ) : null}
      <div ref={list} inert={displayOnly} hidden={Boolean(opened) || form !== null}>
        {notes.ready ? <button type="button" className={`${styles.link} ${styles.mathBack}`} onClick={() => setForm("add")}><Plus size={16} aria-hidden="true" />Add a cost</button> : null}
        <p role="status" className={styles.recurringNote}>
          {state.status === "loading" ? "Checking the past year of receipts"
            : state.status === "failed" ? "Couldn’t check your receipts."
            : ready!.reading ? "Still reading older receipts, so some may be missing."
            : ready!.found.length || maybe.length ? "From the past year of receipts, and what you add." : `No repeating payments found in the past year of receipts.${unclear ? ` ${unclear === 1 ? "1 receipt isn’t counted as paid, so it wasn’t" : `${unclear.toLocaleString()} receipts aren’t counted as paid, so they weren’t`} checked. Go back to a receipt’s month to say you paid it.` : ""}`}
        </p>
        {state.status === "failed" ? <button type="button" className={`${styles.link} ${styles.mathBack}`} onClick={onRetry}>Try again</button> : null}
        {ready?.found.length ? (
          <dl className={styles.math} aria-label="What it adds up to">
            <div><dt>Each month, about</dt><dd>{sumCopy(eachMonth(ready.found, ready.rows))}</dd></div>
            <div><dt>{due.length ? `${due.length} due in the next ${DUE_DAYS} days, about` : `Due in the next ${DUE_DAYS} days`}</dt><dd>{due.length ? sumCopy(due.map(({ payment }) => nextCost(payment))) : "Nothing expected"}</dd></div>
          </dl>
        ) : null}
        {checks.length ? (
          <section className={styles.mathList}>
            <h3>Worth a look</h3>
            <ul aria-label="Worth a look" className={styles.snoozed}>
              {checks.map((check) => (
                <li key={check.id} className={lines.check}>
                  <b>{check.title}</b>
                  <p>{check.reason}</p>
                  <div className={styles.choice} role="group" aria-label={check.title}>
                    {check.payments.map(({ key, shop }) => <button key={key} type="button" onClick={() => setChosen(key)}>{check.payments.length === 1 ? "See payments" : shop}</button>)}
                    <button type="button" data-check="" data-choice="paid" onClick={() => settle(check, true)}><Check aria-hidden="true" />It’s fine</button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {due.length ? (
          <section className={styles.mathList}>
            <h3>Due soon</h3>
            <ul aria-label="Due soon" className={styles.snoozed}>
              {due.map(({ payment, on }) => (
                <li key={`${payment.key} ${on}`}>
                  <button type="button" onClick={() => setChosen(payment.key)}><b className="min-w-0 break-words">{payment.shop}</b><small>{payment.ownDate ? shortDay(on) : `Around ${shortDay(on)}`}</small></button>
                  <span className={styles.recurringAmount}>{signedMoney(nextCost(payment))}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {maybe.length ? (
          <section className={styles.mathList}>
            <h3>May repeat</h3>
            <ul aria-label="May repeat" className={styles.snoozed}>
              {maybe.map((payment) => (
                <li key={payment.key}>
                  <button type="button" data-payment={payment.key} onClick={() => setChosen(payment.key)}><b className="min-w-0 break-words">{payment.shop}</b><small>{whenCopy(payment, now)}</small></button>
                  <span className={styles.recurringAmount}>{signedMoney(payment.last)}</span>
                  {choice(payment)}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {lists.map(([name, rows], removed) => rows.length ? (
          <section key={name} className={styles.mathList}>
            {removed || due.length || checks.length || maybe.length ? <h3>{removed ? name : "All recurring payments"}</h3> : null}
            <ul aria-label={name} className={styles.snoozed}>
              {rows.map((payment) => (
                <li key={payment.key}>
                  <button type="button" data-payment={payment.key} onClick={() => setChosen(payment.key)}>
                    <b className="min-w-0 break-words">{payment.shop}</b>
                    <small>{[whenCopy(payment, now), own(payment) ? "Added by you" : null].filter(Boolean).join(" · ")}</small>
                  </button>
                  {removed ? (
                    <button type="button" className={styles.link} disabled={!notes.ready} aria-label={`Undo, ${payment.shop}`} onClick={() => mark(payment, true)}>Undo</button>
                  ) : (
                    <span className={styles.recurringAmount}>
                      {signedMoney(nextCost(payment))}
                      {payment.up ? <small data-big={payment.rise ? "" : undefined} title={upLabel(payment)!}><ArrowUp aria-hidden="true" /><span className="sr-only">Up </span>{signedMoney(payment.up)}</small> : null}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ) : null)}
        {settled.length ? (
          <section className={styles.mathList}>
            <h3>You said it’s fine</h3>
            <ul aria-label="You said it’s fine" className={styles.snoozed}>
              {settled.map((check) => (
                <li key={check.id}>
                  <button type="button" onClick={() => setChosen(check.payments[0]!.key)}><b>{check.title}</b></button>
                  <button type="button" className={styles.link} aria-label={`Undo, ${check.title}`} onClick={() => settle(check, false)}>Undo</button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </BriefDialog>
  );
}

function OnePayment({ payment, now, mine, reminders, choice, onBack, onRead, onEdit, onDate, onStop }: {
  payment: RecurringPayment;
  now: Date;
  /** The owner added it, and no receipt stands for it. */
  mine: boolean;
  reminders?: RecurringReminders;
  /** The question about a payment that only may repeat. */
  choice?: ReactNode;
  onEdit?: () => void;
  onDate?: (on: string) => void;
  onBack: () => void;
  onRead: (row: MonthReceipt) => void;
  /** Missing until the owner's choices are known, and for one already taken off. */
  onStop?: () => void;
}) {
  const { shop, every, last, usual, nextOn, rise, up, payments, ownDate, maybe } = payment;
  const [dating, setDating] = useState(false);
  function pick(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const on = String(new FormData(event.currentTarget).get("on"));
    if (/^\d{4}-\d{2}-\d{2}$/.test(on) && on >= isoDate(now)) { onDate!(on); setDating(false); }
  }
  return (
    <>
      <button type="button" autoFocus className={`${styles.link} ${styles.mathBack}`} onClick={onBack}><ArrowLeft size={16} aria-hidden="true" />Back to recurring costs</button>
      <dl className={styles.math} aria-label="How it repeats">
        <div><dt>{maybe ? "May repeat" : everyLabel[every]}</dt><dd>{signedMoney(nextCost(payment))}</dd></div>
        {maybe ? null : <div><dt>{ownDate ? "Next" : nextOn < isoDate(now) ? "Expected around" : "Next around"}</dt><dd>{shortDay(nextOn)}</dd></div>}
      </dl>
      {choice}
      {dating ? (
        <form className={styles.amount} onSubmit={pick}>
          <label htmlFor="recurring-date">Next payment date</label>
          <div><input id="recurring-date" name="on" type="date" min={isoDate(now)} defaultValue={nextOn < isoDate(now) ? isoDate(now) : nextOn} required autoFocus /><button type="submit" className={styles.link}>Save</button><button type="button" className={styles.link} onClick={() => setDating(false)}>Cancel</button></div>
        </form>
      ) : (
        <div className={`${search.filters} ${styles.receiptActions}`} role="group" aria-label="Payment">
          {reminders && onStop ? <Remind payment={payment} now={now} reminders={reminders} /> : null}
          {onDate && onStop ? <button type="button" onClick={() => setDating(true)}><span>Change date</span></button> : null}
          {onEdit && mine ? <button type="button" onClick={onEdit}><span>Edit</span></button> : null}
        </div>
      )}
      {rise ? <p className={styles.recurringRise}>{priceRiseSentence(shop, rise)}</p> : up ? <p className={styles.recurringNote}>{upLabel(payment)}.</p> : usual ? <p className={styles.recurringNote}>The last payment, {signedMoney(last)}, looks like it covered missed ones.</p> : null}
      {payments.length ? <section className={styles.mathList}>
        <h3>Past payments</h3>
        <ul aria-label="Past payments" className={styles.snoozed}>
          {payments.map((row) => (
            <li key={row.source}>
              <button type="button" onClick={() => onRead(row)}><b>{formatMailTime(row.received_at)}</b><small className="min-w-0 break-words">{row.subject.trim() || "No subject"}</small></button>
              <span>{signedMoney(row.money)}</span>
            </li>
          ))}
        </ul>
      </section> : null}
      <p className={styles.recurringNote}>{mine ? "It counts in your spending each time it’s due. If a receipt comes for it, the receipt is counted instead." : payment.added ? "You added this too. Only its receipts are counted." : maybe ? "There aren’t enough payments to be sure." : "To cancel, ask One for the link."}</p>
      {onStop ? <button type="button" className={`${styles.link} ${styles.mathBack}`} onClick={onStop}>{mine ? "Remove" : "Not recurring"}</button> : null}
    </>
  );
}

function Remind({ payment, now, reminders }: { payment: RecurringPayment; now: Date; reminders: RecurringReminders }) {
  const box = boxOf(payment);
  const at = reminders.of(payment, box);
  const { on, choices } = reminderChoices(payment, now);
  const save = (when: Date | null) => void reminders.set(payment, box, on, when).then(
    () => when && toast.success(`Reminder set for ${shortDay(isoDate(when))}. It’s on your Overview.`),
    (error: Error) => toast.error(error.message));
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" data-on={at ? "" : undefined}><Bell aria-hidden="true" /><span>{at ? `Reminder ${shortDay(isoDate(at))}` : "Remind me"}</span></button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={6} aria-label={`Remind me about ${shortDay(on)}`} className={`${workspace.typography} ${workspace.portal} ${search.times}`}>
        {choices.map(({ label, at: when }) => <DropdownMenuItem key={label} onSelect={() => save(when)}><span className="flex-1">{label}</span><small>{shortDay(isoDate(when))}</small></DropdownMenuItem>)}
        {at ? <DropdownMenuItem onSelect={() => save(null)}>Don’t remind me</DropdownMenuItem> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
