"use client";

import { useState } from "react";

import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import type { ReceiptSnapshot } from "@/lib/mail/receipt-snapshot";
import { receiptSpending } from "@/lib/mail/receipt-spending";
import { MailLine } from "../mail-hero";
import mailStyles from "../mail-workspace.module.css";
import { MonthHeader } from "./receipt-list-ui";

export function ReceiptBanner({ snapshot }: { snapshot: ReceiptSnapshot | null }) {
  const [open, setOpen] = useState(false);
  const { title, months, partial } = receiptSpending(snapshot);
  return (
    <>
      <MailLine variant="receipts" chip={months[0] ? <p>{months[0].label}</p> : undefined} action={<button type="button" onClick={() => setOpen(true)}>Breakdown</button>}>
        <h2>{title}</h2>
      </MailLine>
      {open ? (
        <AdaptiveDetailSurface
          open={open}
          onOpenChange={setOpen}
          title="Spending by month"
          description="Confirmed payments less refunds from saved receipts. Each currency is shown separately."
          mobilePresentation="sheet"
          surfaceClassName={`${mailStyles.typography} ${mailStyles.portal}`}
        >
          {partial ? <p role="status" className="text-[12px]">Some mail is missing. Totals only include available receipts.</p> : null}
          <div className="divide-y divide-border/60">
            {months.map(({ label, summary }, i) => (
              <MonthHeader key={label} label={label} summary={summary} headingId={`spending-month-${i}`} />
            ))}
            {!months.length ? <p className="text-[12px]">No dated receipts are available yet.</p> : null}
          </div>
        </AdaptiveDetailSurface>
      ) : null}
    </>
  );
}
