import { useId, useState, type FormEvent } from "react";

import { Check, X } from "@/components/icons";
import type { ReceiptAnswer } from "@/lib/mail/mail-receipt-answers";
import type { MonthReceipt } from "@/lib/mail/mail-receipt-month";
import { toMinor } from "@/lib/mail/receipt-money";
import styles from "./mail-inbox.module.css";

/** "I paid this" or "Not a cost", for one email the rules could not read. */
export function MailReceiptChoice({ row, currency, onAnswer }: { row: MonthReceipt; currency: string; onAnswer: (answer: ReceiptAnswer) => void }) {
  const [asking, setAsking] = useState(false);
  const [wrong, setWrong] = useState(false);
  /** Cancel gives the keyboard back to the button that asked. */
  const [cancelled, setCancelled] = useState(false);
  const id = useId();
  const about = `${row.shop || "Unknown sender"}, ${row.subject.trim() || "No subject"}`;
  const answer = (paid: boolean, money = row.money) => onAnswer({ paid, money: paid ? money : null, at: row.received_at });
  // ponytail: the amount is asked for in the total's own currency. Add a picker if owners pay in several.
  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const typed = String(new FormData(event.currentTarget).get("amount")).trim().replace(/^\$/, "").replace(/,(?=\d{3}(\D|$))/g, "");
    const minor = /^\d{1,9}([.,]\d{1,2})?$/.test(typed) ? toMinor(Number(typed.replace(",", ".")), currency) : null;
    if (!minor) return setWrong(true);
    answer(true, { currency, minor: row.refund ? -minor : minor });
  }
  if (asking) {
    return (
      <form className={styles.amount} onSubmit={add} noValidate>
        <label htmlFor={id}>{row.refund ? "How much came back?" : "How much did you pay?"} {currency === "$" ? "In dollars" : `In ${currency}`}</label>
        <div>
          <input id={id} name="amount" inputMode="decimal" autoComplete="off" autoFocus aria-invalid={wrong || undefined} aria-describedby={wrong ? `${id}-wrong` : undefined} onChange={() => setWrong(false)} />
          <button type="submit" className={styles.link}>Add</button>
          <button type="button" className={styles.link} onClick={() => { setAsking(false); setWrong(false); setCancelled(true); }}>Cancel</button>
        </div>
        {wrong ? <p id={`${id}-wrong`} role="alert">Enter an amount, like 12.50.</p> : null}
      </form>
    );
  }
  return (
    <div className={styles.choice} role="group" aria-label={about}>
      <button type="button" data-choice="paid" autoFocus={cancelled} onClick={() => (row.money ? answer(true) : setAsking(true))}><Check aria-hidden="true" />{row.refund ? "I got this back" : "I paid this"}</button>
      <button type="button" data-choice="not" onClick={() => answer(false)}><X aria-hidden="true" />{row.refund ? "Not a refund" : "Not a cost"}</button>
    </div>
  );
}
