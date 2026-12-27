"use client";

import { useEffect, useState } from "react";

import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { spellingQueries, type MailPeople, type MailSearch } from "@/lib/mail/mail-search-model";
import { MailInboxService } from "@/lib/services/mail-inbox-service";

/** Enough rows to learn how a word is written, and few enough to cost Gmail little. */
const ROWS = 3;

/**
 * For a search that found nothing and has no correction among the emails already loaded: asks Gmail about the
 * words one slip away, so `people` learns the real one. Asked once for a search. True while it is asking.
 */
export function useSpellingHelp(boxes: readonly FollowupMailbox[], people: MailPeople, search: MailSearch | null): boolean {
  const [asked, setAsked] = useState<MailSearch | null>(null);
  const word = search ? people.unknown(search.text) : null;
  const asking = Boolean(search && word && asked !== search);
  useEffect(() => {
    if (!asking || !word) return;
    const controller = new AbortController();
    void Promise.allSettled(boxes.flatMap((box) => spellingQueries(word).map(async (query) => {
      const { items } = await MailInboxService.page(box, { folder: "all", query, limit: ROWS }, controller.signal);
      people.add(items.map((item) => ({ ...item, box })));
    }))).then(() => { if (!controller.signal.aborted) setAsked(search); });
    return () => controller.abort();
  }, [asking, boxes, people, search, word]);
  return asking;
}
