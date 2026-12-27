"use client";

import { MorphyCombobox } from "@hushh/morphy/ui/searchable-combobox";
import { MailActionButton } from "./mail-action-button";
import { MailRowFace } from "./mail-card-avatars";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { BriefDialog, snoozeOptions, WhenChoices } from "./mail-brief-menu";
import { useId, useState, type ReactNode } from "react";

import { ChevronDown, MoreHorizontal, Plus } from "@/components/icons";
import type { AttentionItem } from "@/lib/mail/mail-brief-client";
import { mailAvatarIdentity } from "@/lib/mail/mail-avatar-identity";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import {
  mailboxTasks,
  openAsks,
  splitAttention,
  tracksAsk,
  type FollowupMailbox,
  type FollowupSend,
  type MailFollowup,
} from "@/lib/mail/mail-followup-model";
import { formatMailMoment, formatMailTime } from "@/lib/mail/mail-overview-copy";
import { useMailboxNames } from "@/lib/mail/use-mailbox-names";
import { formatLocalDateTime } from "@/lib/utils/local-date-time";
import styles from "./mail-followups-board.module.css";
import { readerWording } from "@/lib/mail/mail-card-text";

/** One button per row: what the owner does next. A finished one has none, unless its file was never checked. */
function nextAction(task: TodoItem, item: MailFollowup, send?: FollowupSend) {
  // A file that arrived and could not be read is the owner's to check, even after the follow-up was sent.
  if (task.status !== "done" && item.arrived) return { label: "Review docs", kind: "plan" as const };
  // Once the owner approved a send, the card says where it is; a failed send goes back to the draft.
  if (task.status !== "done" && (send?.kind === "sending" || send?.kind === "sent"))
    return { label: send.kind === "sending" ? "View send" : "View sent", kind: "plan" as const };
  if (task.status === "done")
    return (item.received?.filename || item.arrived) && !item.reviewed && !item.received?.review ? { label: "Review docs", kind: "plan" as const } : null;
  if (item.draft) return {
    label: item.waiting_on === "participant" && !send ? "Review follow-up" : "Review draft",
    kind: "draft" as const,
  };
  if (item.waiting_on === "owner") return { label: "Draft reply", kind: "draft" as const };
  return { label: "Plan follow-up", kind: "plan" as const };
}

function meta(task: TodoItem, item: MailFollowup, send?: FollowupSend) {
  if (item.arrived || item.received || task.status === "done") return reasonOf(task, item);
  if (send?.kind === "sending") return `Sends ${formatLocalDateTime(send.at * 1000) ?? "soon"}`;
  if (send?.kind === "failed") return "Send did not go through";
  if (item.draftPlan) return `Draft ${formatLocalDateTime(item.draftPlan.dueAt)}`;
  const due = item.due_date && formatLocalDateTime(
    `${item.due_date}T${item.due_time ?? "12:00"}:00`,
    item.due_time ? { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }
      : { month: "short", day: "numeric" },
  );
  const reminder = task.personalReminder?.state === "pending" && formatLocalDateTime(task.personalReminder.dueAt);
  if (item.draft && item.waiting_on === "participant" && !send)
    return [reminder || due, "Not approved"].filter(Boolean).join(" · ");
  if (reminder) return `Reminder ${reminder}`;
  if (item.next) return [reasonOf(task, item), due && `Due ${due}`].filter(Boolean).join(" · ");
  if (item.promised_wording) return `Promised ${item.promised_wording}`;
  if (due) return item.waiting_on === "participant" ? `Reply expected ${due}` : `Due ${due}`;
  return reasonOf(task, item);
}

/** When an email arrived. Findings saved before the brief kept times have only the day. */
export function EmailDay({ on }: { on?: string }) {
  const short = on && on.length > 10 && formatMailTime(on);
  if (short) return <time dateTime={on} title={formatMailMoment(on) ?? undefined}>{short}</time>;
  const day = on && formatLocalDateTime(`${on.slice(0, 10)}T12:00:00`, { month: "short", day: "numeric" });
  return day ? <time dateTime={on.slice(0, 10)}>{day}</time> : null;
}

type Card = ReturnType<typeof mailboxTasks>[number];

/** A follow-up drawn as a row. */
export type TrackedRow = { id: string; source: string; due?: string | null; arrived: boolean; row: ReactNode };

/** The follow-ups, for the page that lists them with the emails One found. */
export type FollowupsBoard = {
  /** False until they were read, so nothing is called empty before that. */
  ready: boolean;
  split: (cards: readonly AttentionItem[]) => { mine: AttentionItem[]; owed: TrackedRow[]; waiting: AttentionItem[]; moving: TrackedRow[] };
  /** Marks what One tracks for a card done. Null when the card is not exactly one follow-up. */
  finish: (card: AttentionItem) => (() => void) | null;
  /** Track a conversation. */
  track: ReactNode;
  done: ReactNode;
  /** Where a dragged row can be dropped, on whichever tab it was picked up. */
  drop: ReactNode;
  /** What was just done, or what went wrong. */
  note: ReactNode;
};

/** When each email the brief quotes came: the time, or else the day. In the order of its cards. */
export const emailDays = (cards: readonly AttentionItem[]) =>
  new Map(cards.flatMap((card) => card.evidence.map((row) => [row.sourceId, row.at ?? row.on] as const)));

/** When the owner answered, else when the email came, else when it became a follow-up. */
function since({ task, item, send }: Card, days?: ReadonlyMap<string, string>) {
  const sent = item.sent?.at ?? (send?.kind === "sent" ? new Date(send.at * 1000).toISOString() : undefined);
  const on = days?.get(item.source);
  if (on && !sent) return <EmailDay on={on} />;
  const at = sent ?? task.createdAt;
  const short = formatMailTime(at);
  return short && (
    <time dateTime={at} title={`${sent ? "Sent" : "Added"} ${formatMailMoment(at)}`}>{short}</time>
  );
}

/** Someone else has the next move: nothing arrived, and the owner's own answer is not what is missing. */
const awaited = ({ item, column, send }: Card) =>
  column === "In Progress" && send?.kind !== "sending" && (item.waiting_on === "participant" || send?.kind === "sent");

/**
 * What a card says about where the conversation stands. A file the owner has confirmed says so, and a
 * file that was never checked is never worded as settled: it is asked to be checked, wherever the
 * card sits.
 */
function reasonOf(task: TodoItem, item: MailFollowup) {
  if (item.received?.outcome === "cancelled") return "A later email withdrew the request.";
  if (item.received?.outcome === "completed" && !item.received.filename) return "A later email settled it.";
  if (item.received?.filename && item.received.review) return "You confirmed the file is the right one.";
  if (item.received?.filename) return "The requested document arrived.";
  if (item.received) return "The expected reply arrived.";
  if (item.arrived) {
    if (item.reviewed) return "You confirmed the file is the right one.";
    return task.status === "done" ? "Marked done before the file was checked." : "A file arrived. Check it is the right one.";
  }
  return readerWording(item.reason || item.fulfilment);
}

export function MailFollowupsBoard({
  tasks,
  mailboxes,
  onTrack,
  onEvidence,
  onAction,
  onDraft,
  onMarkDone,
  onMove,
  onSnooze,
  onDismiss,
  days,
  sends,
  ready = true,
  note,
  draw,
}: {
  tasks: readonly TodoItem[];
  mailboxes: readonly FollowupMailbox[];
  /** The scheduled sends the owner approved, by schedule id. */
  sends?: ReadonlyMap<string, FollowupSend>;
  onTrack: (mailbox?: FollowupMailbox) => void;
  onEvidence: (item: MailFollowup, explain?: boolean) => void;
  onAction: (task: TodoItem) => void;
  onDraft: (task: TodoItem) => void;
  onMove: (task: TodoItem, column: "To Do" | "In Progress") => void;
  onSnooze: (task: TodoItem, until: Date) => void;
  onMarkDone: (task: TodoItem) => void;
  onDismiss: (task: TodoItem) => void;
  days?: ReadonlyMap<string, string>;
  ready?: boolean;
  note?: ReactNode;
  /** The page these are part of. */
  draw: (board: FollowupsBoard) => ReactNode;
}) {
  const doneId = useId();
  const { nameOf, fullOf } = useMailboxNames();
  const [showDone, setShowDone] = useState(false);
  const [dragged, setDragged] = useState<TodoItem | null>(null);
  const [snoozing, setSnoozing] = useState<TodoItem | null>(null);
  const cards = mailboxTasks(tasks, mailboxes, sends);
  const done = cards.filter(card => card.column === "Done");
  const origin = (item: MailFollowup) => {
    if (mailboxes.length < 2) return "";
    const mailbox = mailboxes.find(box => box.account === item.account && box.connection === item.connection);
    return mailbox?.address ? ` · ${nameOf(mailbox.address)}` : "";
  };
  const drawn = (cards: Card[]): TrackedRow[] => cards.map((card) => ({
    id: card.task.id, source: card.item.source, due: card.item.next?.due_date ?? card.item.due_date, arrived: Boolean(card.item.arrived),
    row: <div className={styles.board}>{row(card)}</div>,
  }));
  const row = (card: Card) => {
    const { task, item, column, send } = card;
    const action = nextAction(task, item, send);
    const waiting = awaited(card);
    const when = since(card, days);
    const more = meta(task, item, send);
    const sentSource = item.sent?.source, reply = item.received?.source;
    return (
      <article key={task.id} data-task={task.id} className={styles.card} draggable={column !== "Done"}
        onDragStart={(event) => { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", ""); setDragged(task); }}
        onDragEnd={() => setDragged(null)}>
        <MailRowFace identity={mailAvatarIdentity(item.participant)} />
        <div className={styles.summary}>
          <small><span>{item.participant}{origin(item)}</span>{!waiting && when}</small>
          <h4 className={styles.cardTitle}>{item.next?.title ?? task.title}</h4>
          {/* What someone promised, and by when, says more than the reason it is on the list. */}
          <p>{waiting ? <>Waiting on them{when && <> since {when}</>}{more !== reasonOf(task, item) && ` · ${more}`}</> : more}</p>
        </div>
        <footer className={styles.controls}>
          {action && (
            <MailActionButton type="button" onClick={() => (action.kind === "draft" ? onDraft : onAction)(task)}>
              {action.label}
            </MailActionButton>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger className={styles.more} aria-label={`Actions for ${task.title}`}>
              <MoreHorizontal aria-hidden="true" className="size-5" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className={styles.menu}>
              <DropdownMenuItem onSelect={() => onEvidence(item)}>View conversation</DropdownMenuItem>
              {/* The email that settled it can be in another conversation. */}
              {column === "Done" && reply && (
                <DropdownMenuItem onSelect={() => onEvidence({ ...item, source: reply })}>{item.received?.outcome ? "View later email" : "View reply"}</DropdownMenuItem>
              )}
              {column === "Done" && sentSource && (
                <DropdownMenuItem onSelect={() => onEvidence({ ...item, source: sentSource })}>View sent email</DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => onEvidence(item, true)}>Why am I seeing this?</DropdownMenuItem>
              {action?.kind === "draft" && <DropdownMenuItem onSelect={() => onAction(task)}>Plan follow-up</DropdownMenuItem>}
              <DropdownMenuSeparator />
              {/* One that is scheduled moves when its email goes out, not by hand. */}
              {column !== "To Do" ? (column === "Done" || !item.scheduleId) && <DropdownMenuItem onSelect={() => onMove(task, "To Do")}>Move to needs you</DropdownMenuItem>
                : !item.arrived && !item.scheduleId && <DropdownMenuItem onSelect={() => onMove(task, "In Progress")}>Move to in progress</DropdownMenuItem>}
              {column !== "Done" && <>
                <DropdownMenuItem onSelect={() => setSnoozing(task)}>Snooze</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => onMarkDone(task)}>Mark done</DropdownMenuItem>
              </>}
              <DropdownMenuItem onSelect={() => onDismiss(task)}>Dismiss</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </footer>
      </article>
    );
  };
  const drop = dragged && (
    <section className={`${styles.board} ${styles.group}`} aria-label="Done" data-drop
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => { event.preventDefault(); onMarkDone(dragged); setDragged(null); }}>
      <h3 className={styles.title}>Drop here to mark done</h3>
    </section>
  );
  return (
    <>
      {draw({
        ready,
        note,
        split: (found) => {
          const { mine, owed, waiting, moving } = splitAttention(found, tasks, cards, mailboxes);
          return { mine, waiting, owed: drawn(owed), moving: drawn(moving) };
        },
        finish: (card) => {
          const [ask, another] = openAsks(card);
          const only = ask && another === undefined ? cards.find(({ task, column }) => column === "To Do" && tracksAsk(task, ask)) : undefined;
          return only ? () => onMarkDone(only.task) : null;
        },
        track: mailboxes.length > 1 ? (
          <MorphyCombobox
            aria-label="Track a conversation"
            className={styles.add}
            variant="ghost"
            value=""
            placeholder="Track a conversation"
            leadingIcon={<Plus aria-hidden="true" className="size-5" />}
            searchPlaceholder="Find a mailbox"
            options={mailboxes.map((mailbox, index) => ({
              label: fullOf(mailbox.address) || `Mailbox ${index + 1}`, value: String(index),
            }))}
            onValueChange={value => {
              const mailbox = mailboxes[Number(value)];
              if (mailbox) onTrack(mailbox);
            }}
          />
        ) : (
          <button type="button" className={styles.add} onClick={() => onTrack()}>
            <Plus aria-hidden="true" className="size-5" />
            Track a conversation
          </button>
        ),
        drop,
        done: drop ?? (done.length > 0 ? (
          <section className={`${styles.board} ${styles.group}`} aria-label="Done">
            <h3 className={styles.title}>
              <button type="button" className={styles.fold} aria-expanded={showDone} aria-controls={showDone ? doneId : undefined}
                onClick={() => setShowDone(open => !open)}>
                Done<span>{" "}{done.length}</span>
                <ChevronDown aria-hidden="true" className="size-4" />
              </button>
            </h3>
            {showDone && <div id={doneId} className={styles.panel}>{done.map(row)}</div>}
          </section>
        ) : null),
      })}
      <BriefDialog open={snoozing !== null} onOpenChange={(open) => { if (!open) setSnoozing(null); }} title="Snooze" description={snoozing?.title}>
        {snoozing && (
          <WhenChoices
            options={snoozeOptions(new Date())}
            now={new Date()}
            onPick={(until) => { setSnoozing(null); onSnooze(snoozing, until); }}
          />
        )}
      </BriefDialog>
    </>
  );
}
