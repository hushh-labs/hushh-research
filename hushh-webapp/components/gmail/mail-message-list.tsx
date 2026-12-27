"use client";

import { memo, useId, type KeyboardEvent } from "react";

import { Archive, ArchiveRestore, ArrowBendUpLeft, Clock3, Mail, MailOpen, Paperclip, Star, Trash2 } from "@/components/icons";
import { Skeleton } from "@/components/ui/skeleton";
import { senderOf } from "@/lib/mail/mail-inbox-copy";
import type { MailInboxAction } from "@/lib/mail/mail-inbox-model";
import type { InboxItem } from "@/lib/mail/mail-inbox-list";
import { formatMailMoment, formatMailTime } from "@/lib/mail/mail-overview-copy";
import { openIntent } from "@/lib/mail/open-intent";
import { useMailboxNames } from "@/lib/mail/use-mailbox-names";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import { cn } from "@/lib/utils";
import { MailSwipeRow } from "./mail-swipe-row";
import styles from "./mail-inbox.module.css";

export type MailListView = "expanded" | "compact";
/** Mail the owner sent cannot leave the Inbox, a draft can only be starred or deleted here, and mail in Trash can be restored but not deleted again. */
export type MailRowKind = "mail" | "sent" | "draft" | "spam" | "trash";
export type MailRowHandlers = {
  onOpen: (item: InboxItem) => void;
  onReply: (item: InboxItem) => void;
  onChange: (action: MailInboxAction, items: readonly InboxItem[]) => void;
  onSelect: (item: InboxItem) => void;
  /** Asks before that one draft is deleted: Gmail has no Trash for drafts. */
  onDeleteDraft: (item: InboxItem) => void;
  /** Asks until when. Absent where a snooze cannot be saved. */
  onSnooze?: (item: InboxItem) => void;
};

const subjectOf = (item: InboxItem) => item.subject.trim() || "No subject";

/** One conversation. The row opens it; its other actions are buttons beside that one, never inside it. */
const MailRow = memo(function MailRow({ item, kind: listed, view, now, mailbox, selected, on }: {
  item: InboxItem;
  kind: MailRowKind;
  view: MailListView;
  now: Date;
  /** Named only when several mailboxes are listed together. */
  mailbox: string | null;
  /** Null when the list is not choosing. */
  selected: boolean | null;
  on: MailRowHandlers;
}) {
  // A search lists drafts between other mail.
  const kind = item.draft ? "draft" : listed;
  // Not `disabled`: Up and Down still pass through it.
  const locked = selected !== null && kind === "draft";
  const describedBy = useId();
  const time = formatMailTime(item.received_at, now);
  const sender = kind === "draft" ? (item.to ? `To: ${item.to}` : "") : senderOf(item);
  const subject = subjectOf(item);
  const label = [
    item.unread ? "Unread" : null, kind === "draft" ? "Draft" : null, sender, subject, time,
    item.message_count > 1 ? `${item.message_count} messages` : null,
    item.has_attachment ? "has attachment" : null, item.starred ? "starred" : null, mailbox,
  ].filter(Boolean).join(", ");
  const archive = () => on.onChange("archive", [item]);
  const remove = () => (kind === "draft" ? on.onDeleteDraft(item) : on.onChange("trash", [item]));
  const open = (
    <button
      type="button"
      className={styles.open}
      data-mail-open=""
      aria-label={label}
      aria-describedby={item.preview ? describedBy : undefined}
      aria-pressed={locked ? undefined : selected ?? undefined}
      aria-disabled={locked || undefined}
      onClick={() => (selected === null ? on.onOpen(item) : locked ? undefined : on.onSelect(item))}
      {...openIntent(selected === null && kind !== "draft" ? () => MailFollowupsService.conversationAhead(item.box, item.source) : undefined)}
    >
      <span aria-hidden="true" className={styles.lead}>
        {selected === null ? (item.unread ? <i className={styles.unreadDot} title="Unread" /> : null) : locked ? null : <i className={styles.check} data-on={selected || undefined} />}
      </span>
      <span className={styles.sender}>
        {kind === "draft" ? <span className={styles.draft}>Draft</span> : null}
        <span className={cn(styles.clip, !item.sender.trim() && styles.missing)}>{sender}</span>
        {item.message_count > 1 ? <span className={styles.count} title={`${item.message_count} messages`}>{item.message_count}<span className={styles.unit}> emails</span></span> : null}
        {item.has_attachment ? <span className={styles.file} title="Has attachment"><Paperclip aria-hidden="true" /><span className={styles.unit}>Attachment</span></span> : null}
      </span>
      <span className={styles.marks}>
        {time ? <time dateTime={item.received_at!} title={formatMailMoment(item.received_at) ?? undefined}>{time}</time> : null}
      </span>
      <span className={styles.words}>
        <span className={cn(styles.subject, !item.subject.trim() && styles.missing)}>{subject}</span>
        <span id={describedBy} className={styles.preview}>{item.preview}</span>
      </span>
      {mailbox ? <span className={styles.mailbox} title={item.box.address}>{mailbox}</span> : null}
    </button>
  );
  const star = (
    <button type="button" className={styles.star} aria-pressed={item.starred} aria-label={`Star ${subject}`}
      title={item.starred ? "Remove star" : "Star"} onClick={() => on.onChange(item.starred ? "unstar" : "star", [item])}>
      <Star aria-hidden="true" weight={item.starred ? "fill" : "regular"} />
    </button>
  );
  return (
    <li className={styles.row} data-source={item.source} data-view={view} data-unread={item.unread || undefined} data-selected={selected || undefined} data-choosing={selected !== null || undefined}>
      <MailSwipeRow
        disabled={selected !== null || kind === "sent" || kind === "trash"}
        right={kind !== "mail" ? undefined : { label: "Archive", icon: <Archive />, tone: "accent", run: archive }}
        left={on.onSnooze && kind === "mail" ? { label: "Snooze", icon: <Clock3 />, tone: "accent", run: () => on.onSnooze?.(item) } : { label: "Delete", icon: <Trash2 />, tone: "danger", run: remove }}
      >
        {open}
        {selected === null ? (
            <div className={styles.actions} role="group" aria-label={`Actions for ${subject}`}>
              {kind === "mail" || kind === "sent" ? <button type="button" aria-label="Reply" title="Reply" onClick={() => on.onReply(item)}><ArrowBendUpLeft aria-hidden="true" /></button> : null}
              {kind === "mail" ? <button type="button" aria-label="Archive" title="Archive" onClick={archive}><Archive aria-hidden="true" /></button> : null}
              {kind === "mail" && on.onSnooze ? <button type="button" aria-label="Snooze" title="Snooze" onClick={() => on.onSnooze?.(item)}><Clock3 aria-hidden="true" /></button> : null}
              {kind === "mail" || kind === "spam" ? <button type="button" aria-label={item.unread ? "Mark read" : "Mark unread"} title={item.unread ? "Mark read" : "Mark unread"}
                onClick={() => on.onChange(item.unread ? "mark_read" : "mark_unread", [item])}>
                {item.unread ? <MailOpen aria-hidden="true" /> : <Mail aria-hidden="true" />}
              </button> : null}
              {kind === "trash"
                ? <button type="button" aria-label="Restore" title="Restore" onClick={() => on.onChange("untrash", [item])}><ArchiveRestore aria-hidden="true" /></button>
                : <button type="button" aria-label="Delete" title="Delete" onClick={remove}><Trash2 aria-hidden="true" /></button>}
            </div>
        ) : null}
        {star}
      </MailSwipeRow>
    </li>
  );
});

/** Up and Down go from one conversation to the next, past each row's own buttons. */
function moveFocus(event: KeyboardEvent<HTMLUListElement>) {
  const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  const row = (event.target as Element).closest("li");
  if (!step || !row) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-mail-open]")];
  const next = rows[rows.findIndex((button) => row.contains(button)) + step];
  if (!next) return;
  event.preventDefault();
  next.focus();
}

export function MailMessageList({ items, label, view, now, multiple, kind = "mail", selected, on }: {
  items: readonly InboxItem[];
  label: string;
  view: MailListView;
  now: Date;
  multiple: boolean;
  kind?: MailRowKind;
  /** The chosen conversations, or null when the list is not choosing. */
  selected: ReadonlySet<string> | null;
  /** The same object while its handlers are the same, so only a changed row draws again. */
  on: MailRowHandlers;
}) {
  const { nameOf } = useMailboxNames();
  return (
    <ul className={styles.list} aria-label={label} onKeyDown={moveFocus}>
      {items.map((item) => (
        <MailRow key={item.source} item={item} kind={kind} view={view} now={now} on={on}
          mailbox={multiple ? nameOf(item.box.address) : null} selected={selected ? selected.has(item.source) : null} />
      ))}
    </ul>
  );
}

/** The shape of the rows on their way, at the height they will have, so nothing jumps when they arrive. */
export function MailMessageListSkeleton({ message, view = "expanded", rows = 8 }: { message: string; view?: MailListView; rows?: number }) {
  return (
    <div>
      <p role="status" className="sr-only">{message}</p>
      <ul aria-hidden="true" className={styles.list}>
        {Array.from({ length: rows }, (_, index) => (
          <li key={index} className={styles.row} data-view={view}>
            <div className={cn(styles.open, styles.placeholder)}>
              <span className={styles.lead} />
              <span className={styles.sender}><Skeleton className="h-3 w-32 max-w-full" /></span>
              <span className={styles.marks}><Skeleton className="h-3 w-10" /></span>
              <span className={styles.words}>
                <span className={styles.subject}><Skeleton className="h-3 w-3/5" /></span>
                <span className={styles.preview}><Skeleton className="h-3 w-4/5" /></span>
              </span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
