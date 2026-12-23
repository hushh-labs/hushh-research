import type { FollowupMailbox } from "./mail-followup-model";
import type { InboxItem } from "./mail-inbox-list";
import { mailItemTasks, type MailReminder } from "./mail-reminder-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";

/**
 * A snoozed conversation is one private Task, like a snoozed card. It is tied to the newest message in
 * the Inbox, so a new one ends the snooze early. Gmail is never told: the email stays in its inbox there.
 */
export type Snoozed = { item: InboxItem; until: Date };

export const snoozeKey = ({ thread_ref }: Pick<InboxItem, "thread_ref">) => `thread:${thread_ref}`.slice(0, 64);

/** The newest message in the Inbox itself. A part of it, such as Important, can show an older one. */
export const inboxSource = (item: InboxItem) => item.inbox_source ?? item.source;

export function snoozeMeta(item: InboxItem, state: "snoozed" | "dismissed"): MailReminder {
  return { account: item.box.account, connection: item.box.connection, subject: "conversation", item: snoozeKey(item), state, stamp: item.source, source: item.source };
}

/** Every saved snooze of these mailboxes that has a time, whether or not it has passed. */
export function savedSnoozes(tasks: readonly TodoItem[], boxes: readonly FollowupMailbox[]): Map<string, Snoozed> {
  const out = new Map<string, Snoozed>();
  for (const box of boxes) {
    for (const task of mailItemTasks(tasks, box)) {
      const { mailReminder: meta, personalReminder: reminder } = task;
      if (meta?.subject !== "conversation" || meta.state !== "snoozed" || task.status !== "pending" || !meta.source || !reminder) continue;
      out.set(meta.item, {
        until: new Date(reminder.dueAt),
        // What the task keeps of the email: enough to name it and open it. The rest is read when it opens.
        item: {
          box, source: meta.source, thread_ref: meta.item.slice("thread:".length), subject: task.title, sender: task.notes ?? "", preview: "",
          received_at: null, unread: false, starred: false, has_attachment: false, message_count: 1,
        },
      });
    }
  }
  return out;
}
