"use client";

import { Button } from "@/components/ui/button";
import type { MailBrief } from "@/lib/mail/mail-brief-client";

/** Mail One has listed and not read yet, and the way to have it read. One entry per mailbox shown. */
export function MailUnreadNotice({ pending, busy, onReadNow }: {
  pending: readonly NonNullable<MailBrief["pending"]>[];
  busy: boolean;
  onReadNow: () => void;
}) {
  const count = pending.reduce((sum, row) => sum + row.count, 0);
  if (!count) return null;
  const failed = pending.some(row => row.failed);
  return (
    <div role="status" className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
      <span>
        {failed ? "One couldn't check your mail. " : ""}
        {count === 1 ? "1 email not read yet" : `${count} emails not read yet`}
      </span>
      <Button type="button" variant="outline" size="sm" className="min-h-11" disabled={busy} onClick={onReadNow}>
        {failed ? "Try again" : "Read now"}
      </Button>
    </div>
  );
}
