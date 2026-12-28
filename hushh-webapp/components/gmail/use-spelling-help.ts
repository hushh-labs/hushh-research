"use client";

import { useEffect, useState } from "react";

import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { spellingQueries, type MailPeople, type MailSearch } from "@/lib/mail/mail-search-model";
import { MailInboxService } from "@/lib/services/mail-inbox-service";

/** Enough rows to learn how a word is written, and few enough to cost Gmail little. */
const ROWS = 3;
/** Searches running at one time, for all mailboxes together. */
const AT_ONCE = 4;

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
    const waiting = boxes.flatMap((box) => spellingQueries(word).map((query) => ({ box, query })));
    const work = async () => {
      for (let next = waiting.shift(); next && !controller.signal.aborted; next = waiting.shift()) {
        const { box, query } = next;
        // One search that fails takes nothing from the others.
        await MailInboxService.page(box, { folder: "all", query, limit: ROWS }, controller.signal)
          .then(({ items }) => people.add(items.map((item) => ({ ...item, box }))), () => undefined);
      }
    };
    void Promise.all(Array.from({ length: AT_ONCE }, work)).then(() => { if (!controller.signal.aborted) setAsked(search); });
    return () => controller.abort();
  }, [asking, boxes, people, search, word]);
  return asking;
}
