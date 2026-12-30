"use client";

import { memo, useId, useState, type KeyboardEvent, type ReactNode } from "react";

import { Archive, ArchiveRestore, ArrowBendUpLeft, ChevronDown, Clock3, Mail, MailOpen, Paperclip, Star, Trash2 } from "@/components/icons";
import { Skeleton } from "@/components/ui/skeleton";
import { senderOf } from "@/lib/mail/mail-inbox-copy";
import type { MailInboxAction } from "@/lib/mail/mail-inbox-model";
import type { InboxItem } from "@/lib/mail/mail-inbox-list";
import { formatMailMoment, formatMailTime } from "@/lib/mail/mail-overview-copy";
import { holdsWords } from "@/lib/mail/mail-search-model";
import { openIntent } from "@/lib/mail/open-intent";
import { useMailboxNames } from "@/lib/mail/use-mailbox-names";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import { cn } from "@/lib/utils";
import { Marked } from "./mail-marked";
import { MailInvitation } from "./mail-invitation";
import { MailSwipeRow } from "./mail-swipe-row";
import type { InvitationAnswer, MailInvitation as Invitation } from "./use-mail-invitations";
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
  /** Answers the invitation in an email, or takes the answer back. */
  onInvitation?: (item: InboxItem, wants: InvitationAnswer | "undo") => void;
};

/** Why each row is in the results of a search. */
export type MailFoundBy = { /** Marked wherever a row shows them. */ words: readonly string[]; /** Every word was searched for, so a row that shows none says where it was found. */ explain: boolean };
const NOT_SEARCHED: MailFoundBy = { words: [], explain: false };

/** Where a search found an email whose row shows none of its words, or null when the row shows why itself. */
function foundInside({ words, explain }: MailFoundBy, item: InboxItem, shown: readonly string[]): string | null {
  if (!explain || !words.length || shown.some((text) => holdsWords(text, words))) return null;
  return item.sender_address && holdsWords(item.sender_address, words) ? `Found in ${item.sender_address}` : "Found inside the email";
}

const subjectOf = (item: InboxItem) => item.subject.trim() || "No subject";

/** One conversation. The row opens it; its other actions are buttons beside that one, never inside it. */
const MailRow = memo(function MailRow({ item, kind: listed, view, now, mailbox, selected, foundBy, previews, invitation, on }: {
  item: InboxItem;
  invitation: Invitation | null | undefined;
  kind: MailRowKind;
  view: MailListView;
  now: Date;
  /** Named only when several mailboxes are listed together. */
  mailbox: string | null;
  /** Null when the list is not choosing. */
  selected: boolean | null;
  foundBy: MailFoundBy;
  /** Whether the first words of the email are shown. */
  previews: boolean;
  on: MailRowHandlers | null;
}) {
  // A search lists drafts between other mail.
  const kind = item.draft ? "draft" : listed;
  // Not `disabled`: Up and Down still pass through it.
  const locked = selected !== null && kind === "draft";
  const describedBy = useId();
  const time = formatMailTime(item.received_at, now);
  const sender = kind === "draft" ? (item.to ? `To: ${item.to}` : "") : senderOf(item);
  const subject = subjectOf(item);
  const { words } = foundBy;
  const why = foundInside(foundBy, item, [sender, subject, previews ? item.preview : ""]);
  const label = [
    item.unread ? "Unread" : null, kind === "draft" ? "Draft" : null, sender, subject, time,
    item.message_count > 1 ? `${item.message_count} messages` : null,
    item.has_attachment ? "has attachment" : null, item.starred ? "starred" : null, mailbox,
  ].filter(Boolean).join(", ");
  const archive = () => on?.onChange("archive", [item]);
  const remove = () => (kind === "draft" ? on?.onDeleteDraft(item) : on?.onChange("trash", [item]));
  const open = (
    <button
      disabled={!on}
      type="button"
      className={styles.open}
      data-mail-open=""
      aria-label={label}
      aria-describedby={why || (previews && item.preview) ? describedBy : undefined}
      aria-pressed={locked ? undefined : selected ?? undefined}
      aria-disabled={locked || undefined}
      onClick={() => (selected === null ? on?.onOpen(item) : locked ? undefined : on?.onSelect(item))}
      {...openIntent(on && selected === null && kind !== "draft" ? () => MailFollowupsService.conversationAhead(item.box, item.source) : undefined)}
    >
      <span aria-hidden="true" className={styles.lead}>
        {selected === null ? (item.unread ? <i className={styles.unreadDot} title="Unread" /> : null) : locked ? null : <i className={styles.check} data-on={selected || undefined} />}
      </span>
      <span className={styles.sender}>
        {kind === "draft" ? <span className={styles.draft}>Draft</span> : null}
        <span className={cn(styles.clip, !item.sender.trim() && styles.missing)}><Marked text={sender} words={words} /></span>
        {item.message_count > 1 ? <span className={styles.count} title={`${item.message_count} messages`}>{item.message_count}<span className={styles.unit}> emails</span></span> : null}
        {item.has_attachment ? <span className={styles.file} title="Has attachment"><Paperclip aria-hidden="true" /><span className={styles.unit}>Attachment</span></span> : null}
      </span>
      <span className={styles.marks}>
        {time ? <time dateTime={item.received_at!} title={formatMailMoment(item.received_at) ?? undefined}>{time}</time> : null}
      </span>
      <span className={styles.words}>
        <span className={cn(styles.subject, !item.subject.trim() && styles.missing)}><Marked text={subject} words={words} /></span>
        {why || previews ? (
          <span id={describedBy} className={styles.preview} data-why={why ? "" : undefined}>
            {why ? <b>{why}{previews && item.preview ? ". " : ""}</b> : null}{previews ? <Marked text={item.preview} words={words} /> : null}
          </span>
        ) : null}
      </span>
      {mailbox ? <span className={styles.mailbox} title={item.box.address}>{mailbox}</span> : null}
    </button>
  );
  const star = (
    <button disabled={!on} type="button" className={styles.star} aria-pressed={item.starred} aria-label={`Star ${subject}`}
      title={item.starred ? "Remove star" : "Star"} onClick={() => on?.onChange(item.starred ? "unstar" : "star", [item])}>
      <Star aria-hidden="true" weight={item.starred ? "fill" : "regular"} />
    </button>
  );
  return (
    <li className={styles.row} data-source={item.source} data-view={view} data-unread={item.unread || undefined} data-selected={selected || undefined} data-choosing={selected !== null || undefined}>
      <MailSwipeRow
        disabled={!on || selected !== null || kind === "sent" || kind === "trash"}
        right={kind !== "mail" ? undefined : { label: "Archive", icon: <Archive />, tone: "accent", run: archive }}
        left={on?.onSnooze && kind === "mail" ? { label: "Snooze", icon: <Clock3 />, tone: "accent", run: () => on?.onSnooze?.(item) } : { label: "Delete", icon: <Trash2 />, tone: "danger", run: remove }}
      >
        {open}
        {on?.onInvitation && item.invitation && kind === "mail"
          ? <MailInvitation invitation={invitation} subject={subject} inert={selected !== null} onAct={(wants) => on?.onInvitation?.(item, wants)} /> : null}
        {selected === null ? (
            <div className={styles.actions} role="group" aria-label={`Actions for ${subject}`}>
              {kind === "mail" || kind === "sent" ? <button disabled={!on} type="button" aria-label="Reply" title="Reply" onClick={() => on?.onReply(item)}><ArrowBendUpLeft aria-hidden="true" /><span>Reply</span></button> : null}
              {kind === "mail" ? <button disabled={!on} type="button" aria-label="Archive" title="Archive" onClick={archive}><Archive aria-hidden="true" /><span>Archive</span></button> : null}
              {kind === "mail" && on?.onSnooze ? <button disabled={!on} type="button" aria-label="Snooze" title="Snooze" onClick={() => on?.onSnooze?.(item)}><Clock3 aria-hidden="true" /><span>Snooze</span></button> : null}
              {kind === "mail" || kind === "spam" ? <button disabled={!on} type="button" aria-label={item.unread ? "Mark read" : "Mark unread"} title={item.unread ? "Mark read" : "Mark unread"}
                onClick={() => on?.onChange(item.unread ? "mark_read" : "mark_unread", [item])}>
                {item.unread ? <MailOpen aria-hidden="true" /> : <Mail aria-hidden="true" />}<span>{item.unread ? "Mark read" : "Mark unread"}</span>
              </button> : null}
              {kind === "trash"
                ? <button disabled={!on} type="button" aria-label="Restore" title="Restore" onClick={() => on?.onChange("untrash", [item])}><ArchiveRestore aria-hidden="true" /><span>Restore</span></button>
                : <button disabled={!on} type="button" aria-label="Delete" title="Delete" onClick={remove}><Trash2 aria-hidden="true" /><span>Delete</span></button>}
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

/** Drafts to the same people with the same subject, in the order of the newest of each. Only what is shown changes: each stays its own draft. */
function draftGroups(items: readonly InboxItem[]): { key: string; items: InboxItem[] }[] {
  const groups = new Map<string, { key: string; items: InboxItem[] }>();
  for (const item of items) {
    const subject = item.subject.trim().toLowerCase();
    // An older agent does not say who exactly it is to. Drafts with neither a name nor a subject only look alike.
    const alike = item.recipients && (subject || item.to);
    const key = alike ? JSON.stringify([item.box.account, item.recipients, subject]) : item.source;
    const group = groups.get(key);
    if (group) group.items.push(item);
    else groups.set(key, { key, items: [item] });
  }
  return [...groups.values()];
}

/** One line for several drafts that look the same. It opens to show each one, and does nothing else to them. */
function DraftGroup({ items, view, now, mailbox, previews, children }: { items: readonly InboxItem[]; view: MailListView; now: Date; mailbox: string | null; previews: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const newest = items[0]!;
  const time = formatMailTime(newest.received_at, now);
  const to = newest.to ? `To: ${newest.to}` : "";
  return (
    <>
      <li className={styles.row} data-view={view} data-group="">
        <button type="button" className={styles.open} data-mail-open="" aria-expanded={open} onClick={() => setOpen(!open)}
          aria-label={[`${items.length} drafts`, to, subjectOf(newest), time, mailbox].filter(Boolean).join(", ")}>
          <span aria-hidden="true" className={styles.lead}><ChevronDown data-open={open || undefined} /></span>
          <span className={styles.sender}>
            <span className={styles.draft}>{items.length} drafts</span>
            <span className={styles.clip}>{to}</span>
          </span>
          <span className={styles.marks}>{time ? <time dateTime={newest.received_at!}>{time}</time> : null}</span>
          <span className={styles.words}>
            <span className={cn(styles.subject, !newest.subject.trim() && styles.missing)}>{subjectOf(newest)}</span>
            {previews ? <span className={styles.preview}>{newest.preview}</span> : null}
          </span>
          {mailbox ? <span className={styles.mailbox} title={newest.box.address}>{mailbox}</span> : null}
        </button>
      </li>
      {open ? <li className={styles.group}><ul className={styles.list} aria-label={`${items.length} drafts, ${subjectOf(newest)}`}>{children}</ul></li> : null}
    </>
  );
}

export function MailMessageList({ items, label, view, now, multiple, kind = "mail", selected, foundBy = NOT_SEARCHED, previews = true, invitationOf, on }: {
  items: readonly InboxItem[];
  /** What the calendar says about the invitation in an email. */
  invitationOf?: (item: InboxItem) => Invitation | null | undefined;
  label: string;
  view: MailListView;
  now: Date;
  multiple: boolean;
  kind?: MailRowKind;
  /** The chosen conversations, or null when the list is not choosing. */
  selected: ReadonlySet<string> | null;
  /** The same object while its words are the same. */
  foundBy?: MailFoundBy;
  previews?: boolean;
  /** The same object while its handlers are the same, so only a changed row draws again. */
  on: MailRowHandlers | null;
}) {
  const { nameOf } = useMailboxNames();
  const row = (item: InboxItem) => (
    <MailRow key={item.source} item={item} kind={kind} view={view} now={now} on={on} foundBy={foundBy} previews={previews} invitation={invitationOf ? invitationOf(item) : null}
      mailbox={multiple ? nameOf(item.box.address) : null} selected={selected ? selected.has(item.source) : null} />
  );
  return (
    <ul className={styles.list} aria-label={label} onKeyDown={moveFocus}>
      {kind !== "draft" ? items.map(row) : draftGroups(items).map(({ key, items: alike }) => (alike.length === 1 ? row(alike[0]!) : (
        <DraftGroup key={key} items={alike} view={view} now={now} mailbox={multiple ? nameOf(alike[0]!.box.address) : null} previews={previews}>{alike.map(row)}</DraftGroup>
      )))}
    </ul>
  );
}

/** The shape of the rows on their way, at the height they will have, so nothing jumps when they arrive. */
export function MailMessageListSkeleton({ message, view = "expanded", previews = true, rows = 8 }: { message: string; view?: MailListView; previews?: boolean; rows?: number }) {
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
                {previews ? <span className={styles.preview}><Skeleton className="h-3 w-4/5" /></span> : null}
              </span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
