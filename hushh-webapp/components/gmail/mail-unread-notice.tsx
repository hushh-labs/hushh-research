"use client";

import { useState } from "react";

import { Loader2 } from "@/components/icons";
import { Button } from "@/components/ui/button";
import type { MailBrief } from "@/lib/mail/mail-brief-client";

const emails = (count: number) => (count === 1 ? "1 email" : `${count.toLocaleString("en-US")} emails`);

/** The owner's own ask. `begun` once the check it started is under way. */
type Ask = { count: number; needs: ReadonlySet<string>; begun: boolean };

/** What the owner's check came to. `found` only grows, and is `settled` once another check starts. */
type Outcome = { count: number; needs: ReadonlySet<string>; found: readonly string[]; settled: boolean };

/**
 * Mail One has listed and not checked yet, and the way to have it checked. One entry per mailbox shown.
 * After the owner asks it says that One is checking, and then what came of it.
 */
export function MailUnreadNotice({ pending, busy, onReadNow, needs = [], failed: checkFailed = false, listing = false }: {
  pending: readonly NonNullable<MailBrief["pending"]>[];
  busy: boolean;
  onReadNow: () => void;
  /** What needs the owner now, by id, so the outcome can say how many of them are new. */
  needs?: readonly string[];
  /** A mailbox could not be checked. */
  failed?: boolean;
  /** Older mail is still being listed, so the number is not final. */
  listing?: boolean;
}) {
  const [ask, setAsk] = useState<Ask | null>(null);
  const [done, setDone] = useState<Outcome | null>(null);
  const count = pending.reduce((sum, row) => sum + row.count, 0);
  const failed = checkFailed || pending.some(row => row.failed);
  if (ask && !ask.begun && busy) setAsk({ ...ask, begun: true });
  if (ask?.begun && !busy) {
    setAsk(null);
    setDone(failed ? null : { count: ask.count - count, needs: ask.needs, found: [], settled: false });
  }
  // Follow-ups found by the check arrive a moment after it ends, so they are added until another check starts.
  // A card the owner puts away was still found by it.
  if (done && !done.settled) {
    const late = busy ? [] : needs.filter(id => !done.needs.has(id) && !done.found.includes(id));
    if (busy || late.length) setDone({ ...done, found: [...done.found, ...late], settled: busy });
  }
  const found = done?.found.length ?? 0;
  const outcome = !done ? null : done.count <= 0 ? "That check did not get to them. Try again in a few minutes." : `One checked ${emails(done.count)}. ${found
    ? `${found} new ${found === 1 ? "one needs" : "ones need"} you, under Needs your attention.`
    : "Nothing new needs you."}`;
  if (!count && !ask && !outcome) return null;
  const line = ask ? `One is checking ${emails(ask.count)}. This can take a minute.`
    : !count ? null
    : listing ? `One is still going through older mail. ${emails(count)} found so far.`
    : `${failed ? "One couldn't check your mail. " : ""}${emails(count)} not checked by One yet.`;
  return (
    <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
      <span role="status" className="inline-flex items-center gap-2">
        {ask ? <Loader2 aria-hidden="true" className="size-4 shrink-0 animate-spin" /> : null}
        <span>{[ask ? null : outcome, line].filter(Boolean).join(" ")}</span>
      </span>
      {count && !ask && !listing ? (
        <Button type="button" variant="outline" size="sm" className="min-h-11" disabled={busy} onClick={() => {
          setDone(null);
          setAsk({ count, needs: new Set(needs), begun: false });
          onReadNow();
        }}>
          {failed ? "Try again" : `Check ${emails(count)} now`}
        </Button>
      ) : null}
    </div>
  );
}
