"use client";

import { MorphyCombobox } from "@hushh/morphy/ui/searchable-combobox";
import { SegmentedTabs } from "@hushh/morphy/ui/segmented-tabs";
import { MailActionButton } from "./mail-action-button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MailHero } from "./mail-hero";
import { useState, type DragEvent } from "react";

import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { SwipeKeepRemoveRow } from "@/components/app-ui/swipe-keep-remove-row";
import { ChevronRight, CircleCheck, MoreHorizontal, Plus } from "@/components/icons";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import {
  mailboxTasks,
  type FollowupMailbox,
  type FollowupSend,
  type MailFollowup,
} from "@/lib/mail/mail-followup-model";
import { formatLocalDateTime } from "@/lib/utils/local-date-time";
import mailStyles from "./mail-workspace.module.css";
import styles from "./mail-followups-board.module.css";
import { readerWording } from "@/lib/mail/mail-card-text";

const columns = ["To Do", "In Progress", "Done"] as const;
const emptyCopy = {
  "To Do": "Nothing needs you.",
  "In Progress": "Nothing waiting.",
  Done: "Nothing completed yet.",
} as const;

/** One action per card: what the owner does next. The reason lives behind "Why this?". */
function nextAction(task: TodoItem, item: MailFollowup, send?: FollowupSend) {
  // A file that arrived and could not be read is the owner's to check, even after the follow-up was sent.
  if (task.status !== "done" && item.arrived) return { label: "Review docs", kind: "plan" as const };
  // Once the owner approved a send, the card says where it is; a failed send goes back to the draft.
  if (task.status !== "done" && (send?.kind === "sending" || send?.kind === "sent"))
    return { label: send.kind === "sending" ? "View send" : "View sent", kind: "plan" as const };
  if (task.status === "done")
    return item.received?.filename || (item.arrived && !item.reviewed)
      ? { label: "Review docs", kind: "plan" as const }
      : item.received?.outcome
        ? { label: "View email", kind: "plan" as const }
      : item.received
        ? { label: "View reply", kind: "plan" as const }
        : { label: "View email", kind: "evidence" as const };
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
  if (send?.kind === "sent") return `Sent ${formatLocalDateTime(send.at * 1000) ?? ""}`.trim();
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

const options = columns.map(value => ({ label: value, value }));
type Column = (typeof columns)[number];
type Card = ReturnType<typeof mailboxTasks>[number];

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
  onRemoveDone,
  overviewAttentionCount = 0,
  onOpenOverview,
  sends,
}: {
  tasks: readonly TodoItem[];
  mailboxes: readonly FollowupMailbox[];
  /** The scheduled sends the owner approved, by schedule id. */
  sends?: ReadonlyMap<string, FollowupSend>;
  onTrack: (mailbox?: FollowupMailbox) => void;
  onEvidence: (item: MailFollowup, explain?: boolean) => void;
  onAction: (task: TodoItem) => void;
  onDraft?: (task: TodoItem) => void;
  onMove?: (task: TodoItem, column: "To Do" | "In Progress") => void;
  onSnooze?: (task: TodoItem) => void;
  onMarkDone?: (task: TodoItem) => void | Promise<void>;
  /** Dismisses an open follow-up from the board. */
  onDismiss?: (task: TodoItem) => void | Promise<void>;
  /**
   * Takes a finished conversation out of Done. Given, the Done list can be swiped like the Feed: remove
   * takes the row out, keep leaves it exactly as it was.
   */
  onRemoveDone?: (task: TodoItem) => void | Promise<void>;
  /** Open attention items currently waiting in Overview, shown only when Follow-ups has 0 tracked items. */
  overviewAttentionCount?: number;
  /** Opens the Overview tab to review or track open attention items. */
  onOpenOverview?: () => void;
}) {
  const cards = mailboxTasks(tasks, mailboxes, sends);
  const [selection, setSelection] = useState<Column | null>(null);
  const active = selection ?? columns.find(column => cards.some(card => card.column === column)) ?? "To Do";
  const visible = cards.filter(card => card.column === active);
  const [list, setList] = useState<"Done" | "all" | null>(null);
  const [planning, setPlanning] = useState(false);
  const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState<Column | null>(null);
  function move(task: TodoItem, target: Column) {
    if (target === "Done") void onMarkDone?.(task);
    else onMove?.(task, target);
  }
  const listed = list === "all" ? cards : cards.filter(card => card.column === "Done");
  const plannable = cards.filter(card => card.column !== "Done");
  const attention = new Set(cards.filter(card => card.column === "To Do")
    .map(({item}) => JSON.stringify([item.connection, item.source]))).size;
  const waiting = new Set(cards.filter(card => card.column === "In Progress")
    .map(({item}) => JSON.stringify([item.connection, item.thread]))).size;

  // Only a drag started on this board can move a task. The transfer carries no mailbox details.
  const dragged = cards.find(card => card.task.id === draggingTaskId);
  function destination(event: DragEvent<HTMLDivElement>) {
    if (!dragged) return;
    const index = Array.from(event.currentTarget.querySelectorAll('[role="tab"]'))
      .findIndex(tab => tab.contains(event.target as Node));
    const target = columns[index];
    if (!target || target === dragged.column) return;
    return (target === "Done" ? onMarkDone : onMove) ? target : undefined;
  }
  function endDrag() {
    setDraggingTaskId(null);
    setDragOver(null);
  }
  const origin = (item: MailFollowup) => {
    if (mailboxes.length < 2) return "";
    const mailbox = mailboxes.find(box => box.account === item.account && box.connection === item.connection);
    return mailbox?.address ? ` · ${mailbox.address}` : "";
  };
  const rowText = (card: Card) => (
    <>
      <span className={styles.listTitle}>{card.task.title}</span>
      <span className={styles.listLine}>
        {card.column === "In Progress" ? `Waiting on ${card.item.participant}` : card.item.participant}
        {" · "}
        {card.column}{origin(card.item)}
      </span>
    </>
  );
  const row = (card: Card, onPick: () => void) => (
    <li key={card.task.id}>
      <button type="button" className={styles.listRow} onClick={onPick}>
        {rowText(card)}
      </button>
    </li>
  );
  // Only the Done list swipes: a finished conversation can be kept as it is or removed from Done.
  const doneRow = (card: Card, remove: (task: TodoItem) => void | Promise<void>) => (
    <SwipeKeepRemoveRow
      key={card.task.id}
      label={card.task.title}
      confirmTitle="Remove from Done?"
      surfaceClassName={styles.listRow}
      onOpen={() => {
        setList(null);
        onEvidence(card.item);
      }}
      onRemove={() => remove(card.task)}
    >
      {rowText(card)}
    </SwipeKeepRemoveRow>
  );
  return (
    <section className={styles.board} aria-label="Follow-ups">
      <MailHero variant="followups">
        <div className={styles.links}>
          <button type="button" onClick={() => setSelection("To Do")}>
            {attention} {attention === 1 ? "email needs" : "emails need"} your attention
            <ChevronRight aria-hidden="true" className="size-3.5" />
          </button>
          <button type="button" onClick={() => setSelection("In Progress")}>
            You’re waiting for {waiting} {waiting === 1 ? "reply" : "replies"}
            <ChevronRight aria-hidden="true" className="size-3.5" />
          </button>
        </div>
      </MailHero>
      <div
        data-drop-target={dragOver ?? undefined}
        onDragOver={(event) => {
          const target = destination(event);
          setDragOver(target ?? null);
          if (target) event.preventDefault();
        }}
        onDragLeave={() => setDragOver(null)}
        onDrop={(event) => {
          const target = destination(event);
          endDrag();
          if (!target || !dragged) return;
          event.preventDefault();
          move(dragged.task, target);
        }}
      >
        <SegmentedTabs
          ariaLabel="Follow-up status"
          className={styles.tabs}
          options={options}
          value={active}
          variant="subordinate"
          onValueChange={(value) => {
            const target = columns.find(column => value === column);
            if (target) setSelection(target);
          }}
        />
      </div>
      <section className={styles.panel} aria-label={active}>
        {active === "Done" ? (
          <button type="button" className={styles.completed} disabled={!visible.length}
            aria-label="View Done conversations" onClick={() => setList("Done")}>
            {visible.length} completed
          </button>
        ) : active === "To Do" && mailboxes.length > 1 ? (
          <MorphyCombobox
            aria-label="Track a conversation"
            className={styles.add}
            variant="ghost"
            value=""
            placeholder="Track a conversation"
            leadingIcon={<Plus aria-hidden="true" className="size-5" />}
            searchPlaceholder="Find a mailbox"
            options={mailboxes.map((mailbox, index) => ({
              label: mailbox.address || `Mailbox ${index + 1}`, value: String(index),
            }))}
            onValueChange={value => {
              const mailbox = mailboxes[Number(value)];
              if (mailbox) onTrack(mailbox);
            }}
          />
        ) : (
          <button type="button" className={styles.add} onClick={active === "To Do" ? () => onTrack() : () => setPlanning(true)}>
            <Plus aria-hidden="true" className="size-5" />
            {active === "To Do" ? "Track a conversation" : "Plan a follow-up"}
          </button>
        )}
        {visible.map(({ task, item, send }) => {
          const action = nextAction(task, item, send);
          const sentSource = action.kind === "evidence" && item.sent?.source;
          const canDrag = Boolean(onMove || (active !== "Done" && onMarkDone));
          return (
            <article
              key={task.id}
              className={styles.card}
              draggable={canDrag || undefined}
              data-dragging={draggingTaskId === task.id || undefined}
              onDragStart={canDrag ? (event) => {
                event.dataTransfer?.setData("application/x-mail-followup", "move");
                if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
                setDraggingTaskId(task.id);
              } : undefined}
              onDragEnd={endDrag}
            >
              <div className={styles.summary}>
                <small>{item.participant}{origin(item)}</small>
                <h4 className={styles.cardTitle}>{item.next?.title ?? task.title}</h4>
                <p>{meta(task, item, send)}</p>
              </div>
              <footer className={styles.controls}>
                <MailActionButton type="button" onClick={() => {
                  if (action.kind === "draft" && onDraft) onDraft(task);
                  else if (action.kind === "evidence") onEvidence(sentSource ? { ...item, source: sentSource } : item);
                  else onAction(task);
                }}>
                  {sentSource ? "View sent email" : action.label}
                </MailActionButton>
                <DropdownMenu>
                  <DropdownMenuTrigger className={styles.more} aria-label={`Actions for ${task.title}`}>
                    <MoreHorizontal aria-hidden="true" className="size-5" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className={styles.menu}>
                    <DropdownMenuItem onSelect={() => onEvidence(item)}>View conversation</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => onEvidence(item, true)}>Why this?</DropdownMenuItem>
                    {active !== "Done" && action.kind !== "plan" && (
                      <DropdownMenuItem onSelect={() => onAction(task)}>Plan follow-up</DropdownMenuItem>
                    )}
                    <DropdownMenuItem onSelect={() => setList("all")}>All conversations</DropdownMenuItem>
                    {(onMove || (active !== "Done" && (onMarkDone || onSnooze || onDismiss))) && <DropdownMenuSeparator />}
                    {onMove && columns.map(target => target !== active && target !== "Done" && (
                      <DropdownMenuItem key={target} onSelect={() => move(task, target)}>Move to {target}</DropdownMenuItem>
                    ))}
                    {active !== "Done" && <>
                      {onSnooze && <DropdownMenuItem onSelect={() => onSnooze(task)}>Snooze 1h</DropdownMenuItem>}
                      {onMarkDone && <DropdownMenuItem onSelect={() => void onMarkDone(task)}>Mark done</DropdownMenuItem>}
                      {onDismiss && <DropdownMenuItem onSelect={() => void onDismiss(task)}>Dismiss</DropdownMenuItem>}
                    </>}
                  </DropdownMenuContent>
                </DropdownMenu>
              </footer>
            </article>
          );
        })}
        {!visible.length && (active === "To Do" && !cards.length && overviewAttentionCount > 0 ? (
          <div className={styles.empty} data-testid="followups-overview-bridge">
            {overviewAttentionCount} {overviewAttentionCount === 1 ? "email needs" : "emails need"} your attention in Overview.
            {onOpenOverview && <button type="button" className={styles.add} onClick={onOpenOverview}>Review in Overview</button>}
          </div>
        ) : (
          <div className={styles.empty}>
            {active === "Done" && <CircleCheck aria-hidden="true" className="size-5" />}
            {emptyCopy[active]}
          </div>
        ))}
      </section>
      <AdaptiveDetailSurface
        open={list !== null}
        surfaceClassName={`${mailStyles.typography} ${mailStyles.portal}`}
        onOpenChange={(open) => { if (!open) setList(null); }}
        title={list === "Done" || (list === null && active === "Done") ? "Done" : "Tracked conversations"}
        // The three-dot list opens as a dialog in the middle of the screen on a phone, not up from the bottom.
        mobilePresentation="dialog"
      >
        {listed.length ? (
          <ul className={styles.listRows}>
            {listed.map((card) =>
              list === "Done" && onRemoveDone
                ? doneRow(card, onRemoveDone)
                : row(card, () => { setList(null); onEvidence(card.item); }),
            )}
          </ul>
        ) : (
          <p className={styles.empty}>No conversations here.</p>
        )}
      </AdaptiveDetailSurface>
      <AdaptiveDetailSurface
        open={planning}
        surfaceClassName={`${mailStyles.typography} ${mailStyles.portal}`}
        onOpenChange={setPlanning}
        title="Plan a follow-up"
        description="Choose the conversation to plan a follow-up for."
        mobilePresentation="sheet"
      >
        {plannable.length ? (
          <ul className={styles.listRows}>
            {plannable.map((card) => row(card, () => { setPlanning(false); onAction(card.task); }))}
          </ul>
        ) : (
          <p className={styles.empty}>Nothing to plan a follow-up for.</p>
        )}
      </AdaptiveDetailSurface>
    </section>
  );
}
