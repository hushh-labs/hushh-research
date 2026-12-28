"use client";

import { useEffect, useState } from "react";

import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import type { MailOrigin } from "@/lib/mail/mail-brief-client";
import { formatMailTime } from "@/lib/mail/mail-overview-copy";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import connectType from "@hushh/morphy/ui/connect-type-scale.module.css";
import styles from "./mail-track-dialog.module.css";
import mailStyles from "./mail-workspace.module.css";

/** A conversation One counted, named by its mailbox. Who wrote and about what is read when the list opens. */
export type ListedConversation = { box: MailOrigin; source: string; emails: number };
export type ListedEmail = Awaited<ReturnType<typeof MailFollowupsService.conversationRows>>["items"][number];

/** How many the private agent describes in one request. */
const PAGE = 25;

/** No date sorts last. */
const when = (email: ListedEmail) => Date.parse(email.received_at ?? "") || 0;

/** Exactly the emails behind a count: who wrote, about what, and the way to open each. Reading it changes nothing. */
export function MailCheckedList({ title, conversations, total, onOpen, onClose }: {
  title: string;
  conversations: readonly ListedConversation[];
  /** How many emails were counted. The private agent names a bounded number of them. */
  total: number;
  onOpen: (box: MailOrigin, email: ListedEmail) => void;
  onClose: () => void;
}) {
  const [shown, setShown] = useState(PAGE);
  const [read, setRead] = useState(0);
  const [found, setFound] = useState<ReadonlyMap<string, ListedEmail>>(new Map());
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (read >= conversations.length || failed) return;
    const controller = new AbortController();
    const next = conversations.slice(read, read + PAGE);
    const boxes = [...new Set(next.map(({ box }) => box))];
    Promise.all(boxes.map(box => MailFollowupsService.conversationRows(
      box, next.filter(row => row.box === box).map(row => row.source), controller.signal,
    ))).then(pages => {
      if (controller.signal.aborted) return;
      setFound(old => new Map([...old, ...pages.flatMap(page => page.items.map(row => [row.conversation, row] as const))]));
      setRead(read + PAGE);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [conversations, read, failed]);
  const named = conversations.reduce((sum, row) => sum + row.emails, 0);
  const loading = !failed && read < conversations.length;
  // The agent names them in the order it reads them. They are shown once all are here, so none moves as others arrive.
  const rows = loading ? [] : conversations.flatMap(({ box, source, emails }) => {
    const email = found.get(source);
    return email ? [{ box, email, emails }] : [];
  }).sort((a, b) => when(b.email) - when(a.email));
  return (
    <AdaptiveDetailSurface
      open
      onOpenChange={open => { if (!open) onClose(); }}
      title={title}
      surfaceClassName={`${connectType.surface} ${mailStyles.typography} ${mailStyles.portal}`}
      mobilePresentation="sheet"
      desktopMaxWidthClassName="sm:!max-w-[560px]"
    >
      {named < total ? <p className={styles.state}>{`The first ${named.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} emails.`}</p> : null}
      <ul className={styles.rows}>
        {rows.slice(0, shown).map(({ box, email, emails }) => (
          <li key={email.conversation}>
            <button type="button" className={styles.row} onClick={() => onOpen(box, email)}>
              <span className={styles.subject}>{email.subject}</span>
              <span className={styles.byline}>
                <span className={styles.sender}>{email.sender}</span>
                <span className={styles.date}>{[emails > 1 && `${emails} emails`, email.received_at && formatMailTime(email.received_at)].filter(Boolean).join(" · ")}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {failed ? (
        <div className={styles.state} role="alert">
          <p>Couldn’t load these emails.</p>
          <button type="button" className={styles.link} onClick={() => setFailed(false)}>Try again</button>
        </div>
      ) : loading ? <p className={styles.state} role="status">Loading emails…</p>
        : shown < rows.length ? <button type="button" className={styles.link} onClick={() => setShown(shown + PAGE)}>Show more</button>
        : !rows.length ? <p className={styles.state} role="status">These emails are no longer in this mailbox.</p>
        : null}
    </AdaptiveDetailSurface>
  );
}
