"use client";

import { useRef, useState } from "react";

import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { CheckCircle2, ChevronRight } from "@/components/icons";
import type { CompletedItem } from "@/lib/mail/mail-brief-client";
import { formatSentStamp } from "@/lib/mail/mail-overview-copy";
import connectType from "@/lib/morphy-ux/ui/connect-type-scale.module.css";
import styles from "./mail-completed-stack.module.css";
import mailStyles from "./mail-workspace.module.css";

/** One completed item as a row: what was done, when, and the exact email behind it. */
export function CompletedRow({ item, onView }: { item: CompletedItem; onView: (item: CompletedItem) => void }) {
  return (
    <li className={styles.row} data-testid="completed-row">
      <span className={styles.rowIcon} aria-hidden="true">
        <CheckCircle2 className="size-5" />
      </span>
      <div className={styles.rowText}>
        <h3 className={styles.rowTitle}>{item.title}</h3>
        {item.line ? <p className={styles.rowLine}>{item.line}</p> : null}
        <p className={styles.rowStamp}>{formatSentStamp(item.sentAt)}</p>
        <button type="button" className={styles.link} onClick={() => onView(item)} data-testid="view-sent-email">
          {item.viewLabel ?? "View sent email"}
        </button>
      </div>
    </li>
  );
}

/**
 * What was done lately, without a list that keeps growing down the page.
 *
 * One item is a plain row. Two or more are a stack: the newest on top with the others
 * tucked behind it, which leans and settles when the pointer rests on it. Opening the
 * stack shows every item, card by card, over the page.
 */
export function CompletedStack({ items, onView }: { items: CompletedItem[]; onView: (item: CompletedItem) => void }) {
  const [open, setOpen] = useState(false);
  const stackRef = useRef<HTMLButtonElement>(null);
  const [newest] = items;
  if (!newest) return null;

  if (items.length === 1) {
    return (
      <ul className={styles.panel} data-testid="completed-list">
        <CompletedRow item={newest} onView={onView} />
      </ul>
    );
  }

  const layers = Math.min(items.length - 1, 2);
  return (
    <>
      <button
        ref={stackRef}
        type="button"
        className={styles.stack}
        data-layers={layers}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Recently completed, ${items.length} items. Show all.`}
        onClick={() => setOpen(true)}
        data-testid="completed-stack"
      >
        <span className={`${styles.layer} ${styles.layerFar}`} aria-hidden="true" />
        <span className={`${styles.layer} ${styles.layerNear}`} aria-hidden="true" />
        <span className={styles.front}>
          <span className={styles.rowIcon} aria-hidden="true">
            <CheckCircle2 className="size-5" />
          </span>
          <span className={styles.rowText}>
            <span className={styles.rowTitle}>{newest.title}</span>
            {newest.line ? <span className={styles.rowLine}>{newest.line}</span> : null}
            <span className={styles.rowStamp}>{formatSentStamp(newest.sentAt)}</span>
          </span>
          <span className={styles.more} data-testid="completed-stack-count">
            {items.length} completed
            <ChevronRight aria-hidden="true" className="size-4" />
          </span>
        </span>
      </button>

      <AdaptiveDetailSurface
        open={open}
        onOpenChange={setOpen}
        // Closing returns to the stack that opened it, not to the top of the page.
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          stackRef.current?.focus();
        }}
        title="Recently completed"
        description={`${items.length} completed in the last 30 days.`}
        surfaceClassName={`${connectType.surface} ${mailStyles.typography} ${mailStyles.portal}`}
        mobilePresentation="sheet"
        desktopMaxWidthClassName="sm:!max-w-[520px]"
      >
        <ul className={styles.list} data-testid="completed-dialog-list">
          {items.map((item) => (
            <li key={item.id} className={styles.entry} data-testid="completed-entry">
              <span className={styles.rowIcon} aria-hidden="true">
                <CheckCircle2 className="size-5" />
              </span>
              <div className={styles.rowText}>
                <p className={styles.rowTitle}>{item.title}</p>
                {item.line ? <p className={styles.rowLine}>{item.line}</p> : null}
                <p className={styles.rowStamp}>{formatSentStamp(item.sentAt)}</p>
                <button type="button" className={styles.link} onClick={() => onView(item)} data-testid="view-sent-email">
                  {item.viewLabel ?? "View sent email"}
                </button>
              </div>
            </li>
          ))}
        </ul>
      </AdaptiveDetailSurface>
    </>
  );
}
