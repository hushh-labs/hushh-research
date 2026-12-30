import { ChevronLeft, ChevronRight } from "@/components/icons";
import { countedCopy, monthName, monthTotalCopy } from "@/lib/mail/mail-receipt-month";
import type { ReceiptMonthState } from "./use-receipt-month";
import styles from "./mail-inbox.module.css";
import own from "./mail-receipt-total.module.css";

/** One line above the Receipts list: what they add up to in a month, and the months before it. */
export function MailReceiptTotal({ state, displayOnly, onEarlier, onLater, onRetry, withoutAdded, addedRead = !withoutAdded, hint, onShowMath, onShowRecurring }: {
  state: ReceiptMonthState | null;
  displayOnly?: boolean;
  /** Missing where there is no month to go to. */
  onEarlier?: () => void;
  onLater?: () => void;
  onRetry: () => void;
  /** The owner's own costs could not be read, so they are not in the sum. */
  withoutAdded?: boolean;
  /** The owner's own costs are in the sum. Not so while they are still being read. */
  addedRead?: boolean;
  /** What is due soon, and how much there is to check. Said only beside this month. */
  hint?: string | null;
  onShowMath: () => void;
  onShowRecurring: () => void;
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
  return (
    <div className={styles.total}>
      <div role="status">
        <p>{month} spending</p>
        <strong>{ready ? monthTotalCopy(ready, addedRead) : "Adding up"}</strong>
        {ready?.partial ? <small>Some receipts weren’t read.</small> : null}
        {ready && withoutAdded ? <small>Costs you added aren’t included. They couldn’t be read.</small> : null}
      </div>
      <div className={own.recurring}>
        <button type="button" className={styles.link} onClick={onShowRecurring}>View recurring costs</button>
        {hint ? <small>{hint}</small> : null}
      </div>
      <div className={own.actions}>
        {ready?.rows.length ? <button type="button" className={styles.link} disabled={displayOnly} onClick={onShowMath}>{countedCopy(ready)}</button> : null}
        {ready?.pending ? <button type="button" className={styles.link} disabled={displayOnly} onClick={onRetry}>Read the rest</button> : null}
        {months}
      </div>
    </div>
  );
}
