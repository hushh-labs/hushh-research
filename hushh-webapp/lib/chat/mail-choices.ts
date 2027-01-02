import { mailboxTasks } from "@/lib/mail/mail-followup-model";
import { attentionAllowed } from "@/lib/mail/mail-reminder-model";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { readTodoListState, TODO_LIST_PKM_DOMAIN } from "@/lib/services/todo-list-pkm-service";
import type { TodoItem } from "@/lib/todos/todo-list-model";

/** Limits the agent enforces, and how long a message may wait for the choices. */
const MAX_EACH = 200;
const QUOTE_KEY = 80;
const LOAD_BUDGET_MS = 800;

/** Cut by character, as the agent counts them. */
const quoteKey = (quote: string) => [...quote].slice(0, QUOTE_KEY).join("");

/**
 * What the owner put away or tracks in Mail, for the brief One writes in chat. These are encrypted
 * Tasks their agent cannot read, so this device sends them with the turn.
 */
export function mailChoices(all: readonly TodoItem[], now: Date) {
  const tasks = all.filter((task) => task.sourceAgent === "gmail").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  // One mailbox's decisions are read once, not again for each of its items.
  const allowed = new Map<string, ReturnType<typeof attentionAllowed>>();
  const attention = (meta: Parameters<typeof attentionAllowed>[1]) => {
    const key = `${meta.account} ${meta.connection}`;
    return allowed.get(key) ?? allowed.set(key, attentionAllowed(tasks, meta, now)).get(key)!;
  };
  const hidden = tasks.flatMap(({ mailReminder: meta, status }) => {
    if (!meta?.stamp || meta.manual || meta.subject === "reminder") return [];
    const away = meta.subject === "attention"
      ? !attention(meta)(meta.item, meta.stamp)
      : meta.state === "dismissed" && status === "deleted";
    return away ? [{ connection: meta.connection, item: meta.item, stamp: meta.stamp }] : [];
  });
  // A follow-up the owner made and then deleted is as if it never was: the email's own request is back.
  const mail = tasks.flatMap(({ mailFollowup: item, status }) =>
    item && (item.automatic || status !== "deleted") ? [{ item, status }] : []);
  const followed = mail.flatMap(({ item }) => item.automatic ? [] : [{ connection: item.connection, source: item.source }]);
  const tracked = mail.flatMap(({ item, status }) => {
    const settled = Boolean(item.automatic) && (status !== "pending" || Date.parse(item.snoozedUntil ?? "") > now.getTime());
    return [item, ...(item.next ? [item.next] : [])].map((ask) => ({
      connection: item.connection, source: ask.source, quote: quoteKey(ask.quote), settled,
    }));
  });
  const boxes = [...new Map(mail.map(({ item }) => [`${item.account} ${item.connection}`, item])).values()];
  const followups = mailboxTasks(tasks, boxes, undefined, now).flatMap(({ task, item, column }) => {
    if (column === "Done") return [];
    const { mailFollowup: saved } = task;
    return [{
      connection: item.connection, source: item.source, title: item.title, person: item.participant, due: item.due_date ?? "",
      quotes: [saved!, ...(saved!.next ? [saved!.next] : [])].map((ask) => [ask.source, quoteKey(ask.quote)]),
      owed: column === "To Do" && Boolean(item.arrived || !item.scheduleId),
      holds: Boolean(item.arrived || item.draft),
      thread: saved!.thread,
    }];
  });
  return {
    hidden: hidden.slice(0, MAX_EACH), followed: followed.slice(0, MAX_EACH),
    tracked: tracked.slice(0, MAX_EACH), followups: followups.slice(0, MAX_EACH),
    // The agent must not take a cut list for all of them.
    moreFollowups: followups.length > MAX_EACH,
  };
}

/** An older agent refuses a field it does not know, so `reads` says which of the newer ones this one takes. */
export async function loadMailChoices(
  session: { userId: string; vaultKey: string; vaultOwnerToken: string },
  reads: { threads?: boolean; moreFollowups?: boolean } = {},
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = PersonalKnowledgeModelService.loadDomainData({ ...session, domain: TODO_LIST_PKM_DOMAIN })
    .then((data) => {
      const { moreFollowups, followups, ...choices } = mailChoices(readTodoListState(data).tasks, new Date());
      return {
        ...choices,
        followups: reads.threads ? followups : followups.map(({ thread: _thread, ...item }) => item),
        ...(reads.moreFollowups ? { moreFollowups } : {}),
      };
    })
    .catch(() => null);
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), LOAD_BUDGET_MS); });
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}
