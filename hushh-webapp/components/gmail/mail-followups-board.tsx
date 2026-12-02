"use client";

import type { TodoItem } from "@/lib/todos/todo-list-model";
import {
  mailboxTasks,
  type FollowupMailbox,
  type FollowupSend,
  type MailFollowup,
} from "@/lib/mail/mail-followup-model";
import { formatLocalDateTime } from "@/lib/utils/local-date-time";
import styles from "./mail-followups-board.module.css";

const columns = ["To Do", "In Progress", "Done"] as const;
const emptyCopy = {
  "To Do": "Nothing needs you.",
  "In Progress": "Nothing waiting.",
  Done: "Nothing done yet.",
} as const;

/** One action per card: what the owner does next. The reason lives behind "Why this?". */
function nextAction(task: TodoItem, item: MailFollowup, send?: FollowupSend) {
  // Once the owner approved a send, the card says where it is; a failed send goes back to the draft.
  if (task.status !== "done" && (send?.kind === "sending" || send?.kind === "sent"))
    return { label: send.kind === "sending" ? "View send" : "View sent", kind: "plan" as const };
  if (task.status === "done")
    return item.received?.filename
      ? { label: "Review document", kind: "plan" as const }
      : item.received
        ? { label: "View reply", kind: "plan" as const }
        : { label: "View email", kind: "evidence" as const };
  // A file arrived that could not be read here: the promise is still open, and the owner checks it.
  if (item.arrived) return { label: "Review document", kind: "plan" as const };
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

export function MailFollowupsBoard({
  tasks,
  mailboxes,
  onTrack,
  onEvidence,
  onAction,
  onDraft,
  sends,
}: {
  tasks: readonly TodoItem[];
  mailboxes: readonly FollowupMailbox[];
  /** The scheduled sends the owner approved, by schedule id. */
  sends?: ReadonlyMap<string, FollowupSend>;
  onTrack: () => void;
  onEvidence: (item: MailFollowup, explain?: boolean) => void;
  onAction: (task: TodoItem) => void;
  onDraft?: (task: TodoItem) => void;
}) {
  const cards = mailboxTasks(tasks, mailboxes, sends);
  const conversations = new Set(
    cards.map(({ item }) => JSON.stringify([item.connection, item.thread])),
  ).size;
  const count = (column: string) =>
    cards.filter((card) => card.column === column).length;
  return (
    <section className={styles.board} aria-label="Follow-ups">
      <header className={styles.head}>
        <div>
          <div className={styles.title}>
            <h2>Follow-ups</h2>
            <span>
              {conversations}{" "}
              {conversations === 1 ? "conversation" : "conversations"}
            </span>
          </div>
          <p>
            {count("To Do")} need you · {count("In Progress")} waiting
          </p>
        </div>
        <button type="button" className={styles.primary} onClick={onTrack}>
          Track a conversation
        </button>
      </header>
      <div className={styles.columns}>
        {columns.map((column) => (
          <section key={column} aria-label={column}>
            <h3 className={styles.columnHead}>
              {column} <span className={styles.count}>{count(column)}</span>
            </h3>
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
                      <p className={styles.reason}>
                        {item.received
                          ? item.received.filename
                            ? item.received.review
                              ? "A file arrived. Check it is the right one."
                              : "The requested document arrived."
                            : "The expected reply arrived."
                          : item.arrived
                            ? "A file arrived. Check it is the right one."
                            : item.reason || item.fulfilment}
                      </p>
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
    </section>
  );
}
