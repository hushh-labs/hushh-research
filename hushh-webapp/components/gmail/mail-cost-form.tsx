import { useId, useState } from "react";

import type { CostInput } from "@/lib/mail/mail-receipt-added";
import type { Money } from "@/lib/mail/mail-receipt-month";
import { everyLabel } from "@/lib/mail/mail-receipt-recurring";
import { type Cadence, isoDate } from "@/lib/mail/receipt-cadence";
import { currencyExponent, toMinor } from "@/lib/mail/receipt-money";
import styles from "./mail-inbox.module.css";

const COMMON = ["USD", "INR", "EUR", "GBP"];
const typedAmount = ({ minor, currency }: Money) => { const places = currencyExponent(currency) ?? 2; return (minor / 10 ** places).toFixed(minor % 10 ** places ? places : 0); };

/** A cost the owner pays regularly: what it is, how much, how often and when. */
export function MailCostForm({ start, currency, onSave, onCancel }: { start?: CostInput; currency: string; onSave: (cost: CostInput) => void; onCancel: () => void }) {
  const [wrong, setWrong] = useState<"name" | "amount" | "on" | null>(null);
  const id = useId();
  const own = start?.money.currency ?? (currency === "$" ? "USD" : currency);
  function save(fields: HTMLFormElement) {
    const form = new FormData(fields);
    const text = (name: string) => String(form.get(name) ?? "").trim();
    const code = text("currency"), typed = text("amount").replace(/^[$₹€£]\s?/, "").replace(/,(?=\d{2,3}(\D|$))/g, "");
    const minor = /^\d{1,9}(\.\d{1,3})?$/.test(typed) ? toMinor(Number(typed), code) : null;
    if (!text("name")) return setWrong("name");
    if (!minor) return setWrong("amount");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text("on"))) return setWrong("on");
    onSave({ name: text("name"), money: { currency: code, minor }, every: text("every") as Cadence, on: text("on") });
  }
  const check = (name: typeof wrong) => ({ id: `${id}-${name}`, name: name!, "aria-invalid": wrong === name || undefined, "aria-describedby": wrong === name ? `${id}-wrong` : undefined, onChange: () => setWrong(null) });
  return (
    // Only the button saves. Enter in a box, or on a list in some browsers, would submit a half-finished cost.
    <form className={styles.cost} onSubmit={(event) => event.preventDefault()} noValidate>
      <label htmlFor={`${id}-name`}>Name<input {...check("name")} defaultValue={start?.name} maxLength={80} autoComplete="off" autoFocus placeholder="Rent" /></label>
      <div>
        <label htmlFor={`${id}-amount`}>Amount<input {...check("amount")} defaultValue={start && typedAmount(start.money)} inputMode="decimal" autoComplete="off" placeholder="0.00" /></label>
        <label htmlFor={`${id}-currency`}>Currency<select id={`${id}-currency`} name="currency" defaultValue={own}>{[...new Set([own, ...COMMON])].map((code) => <option key={code}>{code}</option>)}</select></label>
      </div>
      <div>
        <label htmlFor={`${id}-every`}>How often<select id={`${id}-every`} name="every" defaultValue={start?.every ?? "monthly"}>{(Object.keys(everyLabel) as Cadence[]).map((every) => <option key={every} value={every}>{everyLabel[every]}</option>)}</select></label>
        <label htmlFor={`${id}-on`}>Payment date<input {...check("on")} type="date" defaultValue={start?.on ?? isoDate(new Date())} /></label>
      </div>
      {wrong ? <p id={`${id}-wrong`} role="alert">{{ name: "Give it a name.", amount: "Enter an amount, like 12.50.", on: "Choose a date." }[wrong]}</p>
        : <p>It counts in your spending from this date, each time it’s due.</p>}
      <div className={styles.costActions}><button type="button" className={styles.compose} onClick={(event) => save(event.currentTarget.form!)}>{start ? "Save" : "Add"}</button><button type="button" className={styles.link} onClick={onCancel}>Cancel</button></div>
    </form>
  );
}
