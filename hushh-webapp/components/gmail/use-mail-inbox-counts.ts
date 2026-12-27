"use client";

import { useEffect, useRef, useState } from "react";

import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";

/** Drafts in these mailboxes, counted again when `changed` goes up. A missing permission or one failed mailbox never looks like a zero or a total. */
export function useDraftCount(boxes: readonly FollowupMailbox[], active: boolean, changed = 0) {
  const [counts, setCounts] = useState<Readonly<Record<string, number | null>>>({});
  /** When each mailbox may be asked again, so switching one on asks for that one only. */
  const next = useRef(new Map<string, number>());
  const last = useRef(changed);
  useEffect(() => {
    if (!active) return;
    const due = next.current;
    if (last.current !== changed) due.clear();
    last.current = changed;
    const controller = new AbortController();
    const { signal } = controller;
    function refresh() {
      if (document.hidden) return;
      for (const box of boxes) {
        const { account } = box;
        if (Date.now() < (due.get(account) ?? 0)) continue;
        due.set(account, Infinity);
        void MailFollowupsService.folderCounts(box, signal).then(({ drafts }) => drafts, () => null).then((drafts) => {
          if (signal.aborted) return;
          due.set(account, Date.now() + 60_000);
          setCounts((old) => ({ ...old, [account]: drafts }));
        });
      }
    }
    refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      for (const [account, at] of due) if (at === Infinity) due.delete(account);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [active, boxes, changed]);
  // One mailbox that gave no number leaves the sum unknown.
  return boxes.reduce<number | null>((sum, { account }) => (sum === null || counts[account] == null ? null : sum + counts[account]), 0);
}
