import { receiptMonthCopy } from "@/lib/mail/mail-receipt-month";
import type { ReceiptMonthState } from "./use-receipt-month";
import styles from "./mail-inbox.module.css";

/** One line above the Receipts list: what they add up to this month. */
export function MailReceiptTotal({ state, mailboxes, onRetry, onShowMath }: { state: ReceiptMonthState | null; mailboxes: number; onRetry: () => void; onShowMath: () => void }) {
  // The list below already says that the agent needs an update.
  if (!state || state.status === "outdated") return null;
  const month = state.start.toLocaleDateString(undefined, { month: "long" });
  if (state.status === "failed") return (
    <div role="alert" className={styles.notice}>
      <p>Couldn’t add up {month}.</p>
      <button type="button" className={styles.link} onClick={onRetry}>Try again</button>
    </div>
  );
  const copy = state.status === "ready" ? receiptMonthCopy(state.month, mailboxes) : null;
  const math = state.status === "ready" && state.month.rows.length > 0;
  return (
    <div className={styles.total}>
      <div role="status">
        <p>{month} spending</p>
        <strong>{copy?.total ?? "Adding up…"}</strong>
        <small>{copy ? copy.detail : "Reading this month’s receipts."}</small>
      </div>
      {state.status === "ready" && state.month.pending ? <button type="button" className={styles.link} onClick={onRetry}>Read the rest</button> : null}
      {math ? <button type="button" className={styles.link} onClick={onShowMath}>See the math</button> : null}
    </div>
  );
}
