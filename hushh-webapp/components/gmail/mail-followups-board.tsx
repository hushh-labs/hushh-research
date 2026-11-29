"use client";

import { FileText } from "@/components/icons";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import {
  mailboxTasks,
  type FollowupMailbox,
  type MailFollowup,
} from "@/lib/mail/mail-followup-model";
import styles from "./mail-followups-board.module.css";

const columns = ["To Do", "In Progress", "Done"] as const;
export function MailFollowupsBoard({
  tasks,
  mailboxes,
  onTrack,
  onEvidence,
  onAction,
  onDraft,
}: {
  tasks: readonly TodoItem[];
  mailboxes: readonly FollowupMailbox[];
  onTrack: () => void;
  onEvidence: (item: MailFollowup, explain?: boolean) => void;
  onAction: (task: TodoItem) => void;
  onDraft?: (task: TodoItem) => void;
}) {
  const cards = mailboxTasks(tasks, mailboxes);
  const conversations = new Set(
    cards.map(({ item }) => JSON.stringify([item.connection, item.thread])),
  ).size;
  const documents = cards.filter(({ item }) => item.document);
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
        <button className={styles.primary} onClick={onTrack}>
          Track a conversation
        </button>
      </header>
      {documents.length > 0 && (
        <div className={styles.documents}>
          {documents.map(({ item, task }) => (
            <button key={task.id} onClick={() => onEvidence(item)}>
              <FileText aria-hidden="true" size={18} />
              <span>
                {item.document}
                <small>
                  {item.received ? "Received" : "Awaiting document"}
                </small>
              </span>
            </button>
          ))}
        </div>
      )}
      <div className={styles.columns}>
        {columns.map((column) => (
          <section key={column} aria-label={column}>
            <h3>
              {column} <span>{count(column)}</span>
            </h3>
            <div className={styles.stack}>
              {cards
                .filter((card) => card.column === column)
                .map(({ task, item }) => (
                  <article key={task.id}>
                    <small>
                      {column === "Done"
                        ? item.participant
                        : item.draft ? `Draft ready · ${item.participant}`
                          : item.waiting_on === "owner"
                          ? `Waiting on you · ${item.participant}`
                          : `Waiting on ${item.participant}`}
                    </small>
                    <h4>{task.title}</h4>
                    <p>
                      {item.received
                        ? item.received.filename
                          ? "The requested document arrived."
                          : "The expected reply arrived."
                        : item.reason || item.fulfilment}
                    </p>
                    {item.promised_wording && (
                      <small>Promised {item.promised_wording}</small>
                    )}
                    {item.draftPlan && <small>Draft scheduled</small>}
                    {task.status === "pending" && (
                      <button
                        className={styles.plan}
                        onClick={() => onAction(task)}
                      >
                        Plan follow-up
                      </button>
                    )}
                    <footer>
                      {task.status === "done" ? (
                        <button onClick={() => onAction(task)}>
                          {item.received && !item.received.filename ? "View reply" : "Review outcome"}
                        </button>
                      ) : (item.waiting_on === "owner" || item.draft) && onDraft ? (
                        <button onClick={() => onDraft(task)}>
                          {item.draft ? "Review draft" : "Draft follow-up"}
                        </button>
                      ) : (
                        <button onClick={() => onEvidence(item)}>
                          View conversation
                        </button>
                      )}
                      <button onClick={() => onEvidence(item, true)}>
                        Why this?
                      </button>
                    </footer>
                  </article>
                ))}
              {!count(column) && (
                <p className={styles.empty}>
                  {column === "To Do"
                    ? "Nothing needs you here."
                    : column === "Done"
                      ? "No completed follow-ups yet."
                      : "No conversations waiting for a reply."}
                </p>
              )}
            </div>
          </section>
        ))}
      </div>
    </section>
  );
}
