import { ChevronLeft, ChevronRight } from "@/components/icons";
import { monthName, receiptMonthCopy } from "@/lib/mail/mail-receipt-month";
import type { ReceiptMonthState } from "./use-receipt-month";
import styles from "./mail-inbox.module.css";

/** One line above the Receipts list: what they add up to in a month, and the months before it. */
export function MailReceiptTotal({ state, mailboxes, onEarlier, onLater, onRetry, onShowMath }: {
  state: ReceiptMonthState | null;
  mailboxes: number;
  /** Missing where there is no month to go to. */
  onEarlier?: () => void;
  onLater?: () => void;
  onRetry: () => void;
  onShowMath: () => void;
}) {
  // The list below already says that the agent needs an update.
  if (!state || state.status === "outdated") return null;
  const month = monthName(state.start);
  const months = (
    <span role="group" aria-label="Month" className={styles.months}>
      <button type="button" className={styles.link} aria-label="Previous month" title="Previous month" disabled={!onEarlier} onClick={onEarlier}><ChevronLeft aria-hidden="true" /></button>
      <button type="button" className={styles.link} aria-label="Next month" title="Next month" disabled={!onLater} onClick={onLater}><ChevronRight aria-hidden="true" /></button>
    </span>
  );
  if (state.status === "failed") return (
    <div role="alert" className={styles.notice}>
      <p>Couldn’t add up {month}.</p>
      <button type="button" className={styles.link} onClick={onRetry}>Try again</button>
      {months}
    </div>
  );
  const ready = state.status === "ready" ? state.month : null;
  const copy = ready && receiptMonthCopy(ready, mailboxes);
  return (
    <div className={styles.total}>
      <div role="status">
        <p>{month} spending</p>
        <strong>{!copy ? "Adding up…" : onLater && !ready!.net.length ? "Nothing" : copy.total}</strong>
        <small>{copy ? copy.detail : "Reading the month’s receipts."}</small>
      </div>
      <div>
        {ready?.rows.length ? <button type="button" className={styles.link} onClick={onShowMath}>See the math</button> : null}
        {ready?.pending ? <button type="button" className={styles.link} onClick={onRetry}>Read the rest</button> : null}
        {months}
      </div>
    </div>
  );
}
