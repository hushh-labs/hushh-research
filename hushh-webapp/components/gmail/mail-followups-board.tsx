"use client";

import { useState } from "react";

import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { SwipeKeepRemoveRow } from "@/components/app-ui/swipe-keep-remove-row";
import { ChevronRight, MoreVertical, Plus } from "@/components/icons";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import {
  mailboxTasks,
  type FollowupMailbox,
  type FollowupSend,
  type MailFollowup,
} from "@/lib/mail/mail-followup-model";
import { formatLocalDateTime } from "@/lib/utils/local-date-time";
import styles from "./mail-followups-board.module.css";
import { readerWording } from "@/lib/mail/mail-card-text";

const columns = ["To Do", "In Progress", "Done"] as const;
const emptyCopy = {
  "To Do": "Nothing needs you.",
  "In Progress": "Nothing waiting.",
  Done: "Nothing done yet.",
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
  // A file arrived that could not be read here: the promise is still open, and the owner checks it.
  if (item.arrived) return { label: "Review docs", kind: "plan" as const };
  if (item.draft) return { label: "Review draft", kind: "draft" as const };
  if (item.waiting_on === "owner") return { label: "Draft reply", kind: "draft" as const };
  return { label: "Follow up", kind: "plan" as const };
}

function meta(task: TodoItem, item: MailFollowup, send?: FollowupSend) {
  if (task.status === "done") return item.promised_wording ? `Promised ${item.promised_wording}` : "";
  if (send?.kind === "sending") return `Sends ${formatLocalDateTime(send.at * 1000) ?? "soon"}`;
  if (send?.kind === "sent") return `Sent ${formatLocalDateTime(send.at * 1000) ?? ""}`.trim();
  if (send?.kind === "failed") return "Send did not go through";
  if (item.draftPlan) return `Draft ${formatLocalDateTime(item.draftPlan.dueAt)}`;
  if (task.personalReminder?.state === "pending") return `Reminder ${formatLocalDateTime(task.personalReminder.dueAt)}`;
  return item.promised_wording ? `Promised ${item.promised_wording}` : "";
}

const columnClass = { "To Do": "todo", "In Progress": "progress", Done: "done" } as const;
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
  onRemoveDone,
  sends,
  overviewCount,
}: {
  tasks: readonly TodoItem[];
  /**
   * How many conversations the Overview lists as needing the owner. The board holds only the ones the
   * owner started, so the two numbers differ by design; this lets the board say so in one line instead
   * of showing "0 need you" under an Overview that says 26.
   */
  overviewCount?: number;
  mailboxes: readonly FollowupMailbox[];
  /** The scheduled sends the owner approved, by schedule id. */
  sends?: ReadonlyMap<string, FollowupSend>;
  onTrack: () => void;
  onEvidence: (item: MailFollowup, explain?: boolean) => void;
  onAction: (task: TodoItem) => void;
  onDraft?: (task: TodoItem) => void;
  /**
   * Takes a finished conversation out of Done. Given, the Done list can be swiped like the Feed: remove
   * takes the row out, keep leaves it exactly as it was.
   */
  onRemoveDone?: (task: TodoItem) => void | Promise<void>;
}) {
  const cards = mailboxTasks(tasks, mailboxes, sends);
  // The two lists the column buttons open: every conversation in a column, or all of them; and the
  // open conversations a follow-up can still be planned for.
  const [list, setList] = useState<Column | "all" | null>(null);
  const [planning, setPlanning] = useState(false);
  const conversations = new Set(
    cards.map(({ item }) => JSON.stringify([item.connection, item.thread])),
  ).size;
  const count = (column: string) =>
    cards.filter((card) => card.column === column).length;
  const listed = list ? cards.filter((card) => list === "all" || card.column === list) : [];
  const plannable = cards.filter((card) => card.column !== "Done");
  const rowText = (card: Card) => (
    <>
      <span className={styles.listTitle}>{card.task.title}</span>
      <span className={styles.listLine}>
        {card.column === "In Progress" ? `Waiting on ${card.item.participant}` : card.item.participant}
        {" · "}
        {card.column}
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
      <header className={styles.head}>
        <div>
          <div className={styles.title}>
            <h2>Follow-ups</h2>
            <button
              type="button"
              className={styles.countButton}
              aria-label={`View all ${conversations} tracked ${conversations === 1 ? "conversation" : "conversations"}`}
              onClick={() => setList("all")}
            >
              {conversations} {conversations === 1 ? "conversation" : "conversations"}
              <ChevronRight aria-hidden="true" className="size-4" />
            </button>
          </div>
          <p>
            {count("To Do")} need you · {count("In Progress")} waiting
          </p>
          {overviewCount ? (
            <p className={styles.overviewNote} data-testid="followups-overview-note">
              Overview lists {overviewCount} that {overviewCount === 1 ? "needs" : "need"} you. This board shows only the conversations you
              track or have started a reply to.
            </p>
          ) : null}
        </div>
        <button type="button" className={styles.primary} onClick={onTrack}>
          Track a conversation
        </button>
      </header>
      <div className={styles.columns}>
        {columns.map((column) => (
          <section key={column} aria-label={column} className={styles[columnClass[column]]}>
            <header className={styles.columnHeader}>
              <h3 className={styles.columnHead}>
                {column} <span className={styles.count}>{count(column)}</span>
              </h3>
              <div className={styles.columnActions}>
                {column === "To Do" ? (
                  <button type="button" className={styles.columnIcon} aria-label="Track a conversation in To Do" title="Track a conversation" onClick={onTrack}>
                    <Plus aria-hidden="true" className="size-5" />
                  </button>
                ) : null}
                {column === "In Progress" ? (
                  <button type="button" className={styles.columnIcon} aria-label="Plan a follow-up" title="Plan a follow-up" onClick={() => setPlanning(true)}>
                    <Plus aria-hidden="true" className="size-5" />
                  </button>
                ) : null}
                <button type="button" className={styles.columnIcon} aria-label={`View ${column} conversations`} title={`View ${column}`} onClick={() => setList(column)}>
                  <MoreVertical aria-hidden="true" className="size-5" />
                </button>
              </div>
            </header>
            <div className={styles.stack}>
              {cards
                .filter((card) => card.column === column)
                .map(({ task, item, send }) => {
                  const action = nextAction(task, item, send);
                  const when = meta(task, item, send);
                  return (
                    <article key={task.id} className={styles.card}>
                      <small className={styles.eyebrow}>
                        {column === "In Progress" ? `Waiting on ${item.participant}` : item.participant}
                      </small>
                      <h4 className={styles.cardTitle}>{task.title}</h4>
                      <p className={styles.reason}>{reasonOf(task, item)}</p>
                      {when && <small className={styles.meta}>{when}</small>}
                      <footer className={styles.actions}>
                        <button
                          type="button"
                          className={styles.action}
                          onClick={() =>
                            action.kind === "draft" && onDraft
                              ? onDraft(task)
                              : action.kind === "evidence"
                                ? onEvidence(item)
                                : onAction(task)
                          }
                        >
                          {action.label}
                        </button>
                        <button
                          type="button"
                          className={styles.quiet}
                          onClick={() => onEvidence(item, true)}
                        >
                          Why this?
                        </button>
                      </footer>
                    </article>
                  );
                })}
              {!count(column) && <p className={styles.empty}>{emptyCopy[column]}</p>}
            </div>
          </section>
        ))}
      </div>
      <AdaptiveDetailSurface
        open={list !== null}
        onOpenChange={(open) => { if (!open) setList(null); }}
        title={list === "all" || list === null ? "Tracked conversations" : list}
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
