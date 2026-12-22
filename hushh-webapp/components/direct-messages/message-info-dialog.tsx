"use client";

import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Receipt =
  | { kind: "people"; delivered: boolean; deliveredAt?: string | null; readAt?: string | null }
  | { kind: "circle"; recipientCount: number | null; readCount: number };

function Timestamp({ value }: { value: string | null | undefined }) {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime())
    ? <time dateTime={date.toISOString()}>{date.toLocaleString([], {
      year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    })}</time>
    : <>Time unavailable</>;
}

/** Metadata from the currently admitted row only; never fetches another person's receipts. */
export function MessageInfoDialog({ open, onOpenChange, sentAt, editedAt, receipt, onCloseAutoFocus }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sentAt?: string | null;
  editedAt?: string | null;
  receipt?: Receipt;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const circleCountAvailable = receipt?.kind === "circle" &&
    Number.isSafeInteger(receipt.recipientCount) && receipt.recipientCount! >= 0 &&
    Number.isSafeInteger(receipt.readCount) && receipt.readCount >= 0 &&
    receipt.readCount <= receipt.recipientCount!;
  return <Dialog modal open={open} onOpenChange={onOpenChange}>
    <DialogContent data-one-type-scale="16-14-12" data-messages-type-scale className="sm:max-w-sm" srDescription="Server-confirmed message details."
      onCloseAutoFocus={onCloseAutoFocus}>
      <DialogHeader><DialogTitle>Message info</DialogTitle></DialogHeader>
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-6 gap-y-4 text-sm">
        <dt className="text-muted-foreground">Sent</dt><dd className="m-0 text-end"><Timestamp value={sentAt} /></dd>
        {editedAt ? <><dt className="text-muted-foreground">Edited</dt><dd className="m-0 text-end"><Timestamp value={editedAt} /></dd></> : null}
        {receipt?.kind === "people" ? <>
          <dt className="text-muted-foreground">Delivery</dt>
          <dd className="m-0 text-end">{receipt.deliveredAt ? <Timestamp value={receipt.deliveredAt} />
            : receipt.delivered || receipt.readAt ? "Confirmed" : "Awaiting receipt"}</dd>
          <dt className="text-muted-foreground">Read</dt>
          <dd className="m-0 text-end">{receipt.readAt ? <Timestamp value={receipt.readAt} /> : "Not yet confirmed"}</dd>
        </> : null}
        {receipt?.kind === "circle" ? <>
          <dt className="text-muted-foreground">Read</dt>
          <dd className="m-0 text-end">{circleCountAvailable
            ? receipt.recipientCount === 0 ? "No recipients" : `${receipt.readCount} of ${receipt.recipientCount}`
            : "Receipt unavailable"}</dd>
        </> : null}
      </dl>
    </DialogContent>
  </Dialog>;
}
