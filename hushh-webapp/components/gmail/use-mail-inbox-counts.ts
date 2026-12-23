"use client";

import { useEffect, useState } from "react";

import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";

/** Drafts in these mailboxes, counted again when `changed` goes up. A missing permission or one failed mailbox never looks like a zero or a total. */
export function useDraftCount(boxes: readonly FollowupMailbox[], active: boolean, changed = 0) {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const { signal } = controller;
    let next = 0;
    async function refresh() {
      if (document.hidden || Date.now() < next) return;
      next = Infinity;
      try {
        const parts = await Promise.all(boxes.map((box) => MailFollowupsService.folderCounts(box, signal)));
        if (!signal.aborted) setCount(parts.reduce((total, part) => total + part.drafts, 0));
      } catch {
        if (!signal.aborted) setCount(null);
      } finally {
        next = Date.now() + 60_000;
      }
    }
    void refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [active, boxes, changed]);
  return count;
}
