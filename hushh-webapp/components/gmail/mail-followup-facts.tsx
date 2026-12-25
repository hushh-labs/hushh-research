import type { MailFollowup } from "@/lib/mail/mail-followup-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { formatLocalDateTime } from "@/lib/utils/local-date-time";
import styles from "./mail-followup-dialog.module.css";

/** What tracking a conversation means, under its emails: what One watches for, who acts next, when it reminds. */
export function MailFollowupFacts({ item, reminder }: { item: MailFollowup; reminder?: TodoItem["personalReminder"] }) {
  const due = item.due_date && formatLocalDateTime(`${item.due_date}T${item.due_time ?? "12:00"}:00`,
    { month: "short", day: "numeric", ...(item.due_time && { hour: "numeric", minute: "2-digit" }) });
  const facts = [
    [item.watching === false ? "Waiting for" : "Watching for", item.next?.quote ?? item.fulfilment],
    ["Next to act", item.waiting_on === "owner" ? "You" : item.participant],
    ["Due", [item.promised_wording && `Promised ${item.promised_wording}`, due].filter(Boolean).join(" · ")],
    ["Reminder", (reminder?.state === "pending" && formatLocalDateTime(reminder.dueAt)) || "None set"],
  ];
  return (
    <section aria-label="This follow-up">
      <h3 className={styles.heading}>This follow-up</h3>
      <dl className={styles.facts}>
        {facts.map(([name, value]) => value ? <div key={name}><dt>{name}</dt><dd>{value}</dd></div> : null)}
      </dl>
    </section>
  );
}
