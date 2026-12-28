"use client";

import { useEffect, useRef, type ReactNode } from "react";

import { Archive, ArchiveRestore, ChevronLeft, Clock3, Mail, MailOpen, Star, Trash2 } from "@/components/icons";
import type { MailForward } from "@/lib/mail/mail-forward";
import type { InboxItem } from "@/lib/mail/mail-inbox-list";
import type { MailInboxAction } from "@/lib/mail/mail-inbox-model";
import type { MailRowKind } from "./mail-message-list";
import { MailThread } from "./mail-thread";
import { MailboxName } from "./mailbox-name";
import styles from "./mail-inbox.module.css";
import own from "./mail-inbox-reader.module.css";

/** An opened conversation, in the list's place. Everything a swipe or a hover does is a button here. */
export function MailInboxReader({ item, kind, backLabel, showMailbox, onBack, onReply, onForward, onChange, onSnooze, tools }: {
  item: InboxItem;
  kind: MailRowKind;
  backLabel: string;
  /** All Mail names the mailbox; one mailbox on screen needs no name. */
  showMailbox: boolean;
  onBack: () => void;
  onReply: (item: InboxItem, all?: boolean) => void;
  onForward?: (prefill: MailForward) => void;
  /** The change was made; the ones that take the conversation out of the list also go back to it. */
  onChange: (action: MailInboxAction) => void;
  onSnooze?: () => void;
  /** What this list adds, such as a receipt's category. */
  tools?: ReactNode;
}) {
  const { box, source } = item;
  // What is in Trash or Spam is put back or deleted, never answered.
  const answerable = kind !== "trash" && kind !== "spam";
  const reader = useRef<HTMLElement>(null);
  // Opening is a change of place, so focus moves to it.
  useEffect(() => { reader.current?.focus({ preventScroll: true }); }, []);

  return (
    <article ref={reader} tabIndex={-1} className={styles.reader} aria-label="Opened email">
      <div className={styles.readerBar}>
        <button type="button" className={styles.back} onClick={onBack} aria-label={`Back to ${backLabel}`}>
          <ChevronLeft aria-hidden="true" /><span>{backLabel}</span>
        </button>
        <div role="group" aria-label="Email actions" className={styles.readerActions}>
          <button type="button" aria-label="Star" aria-pressed={item.starred} title={item.starred ? "Remove star" : "Star"}
            onClick={() => onChange(item.starred ? "unstar" : "star")}>
            <Star aria-hidden="true" weight={item.starred ? "fill" : "regular"} /><span>{item.starred ? "Starred" : "Star"}</span>
          </button>
          {kind === "mail" ? (
            <>
              <button type="button" aria-label="Archive" title="Archive" onClick={() => onChange("archive")}><Archive aria-hidden="true" /><span>Archive</span></button>
              {onSnooze ? <button type="button" aria-label="Snooze" title="Snooze" onClick={onSnooze}><Clock3 aria-hidden="true" /><span>Snooze</span></button> : null}
              {item.unread
                ? <button key="read" type="button" aria-label="Mark read" title="Mark read" onClick={() => onChange("mark_read")}><MailOpen aria-hidden="true" /><span>Mark read</span></button>
                : <button key="read" type="button" aria-label="Mark unread" title="Mark unread" onClick={() => onChange("mark_unread")}><Mail aria-hidden="true" /><span>Mark unread</span></button>}
            </>
          ) : null}
          {kind === "trash"
            ? <button type="button" className={own.named} onClick={() => onChange("untrash")}><ArchiveRestore aria-hidden="true" />Restore</button>
            : <button type="button" className={own.named} onClick={() => onChange("trash")}><Trash2 aria-hidden="true" />Delete</button>}
        </div>
      </div>
      <div className={`${styles.card} ${styles.readerCard}`}>
        {showMailbox ? <p className={styles.readerMailbox}><MailboxName address={box.address} /></p> : null}
        {tools}
        <MailThread box={box} source={source} subject={item.subject} sender={item.sender} receivedAt={item.received_at} count={item.message_count} marked={null}
          onReply={answerable ? (from) => onReply({ ...item, source: from }) : undefined} onReplyAll={answerable ? (from) => onReply({ ...item, source: from }, true) : undefined}
          onForward={answerable ? onForward : undefined} canSummarize={answerable} />
      </div>
    </article>
  );
}
