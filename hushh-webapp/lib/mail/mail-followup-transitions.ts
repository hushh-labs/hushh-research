import { followupSchema, type MailFollowup, type FollowupMailbox } from "./mail-followup-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";

export type ReplyDecision = {
  next?: MailFollowup["next"] | null;
  received?: MailFollowup["received"];
  asks: MailFollowup[];
};

export function appendFindings(
  rows: TodoItem[],
  box: Pick<FollowupMailbox, "account" | "connection">,
  findings: MailFollowup[],
  create: (item: MailFollowup) => TodoItem,
) {
  // Include completed and deleted identities. A recheck must never revive them.
  const ids = new Set(rows.map((row) => row.id));
  const assigned = new Set(
    rows.flatMap(({ mailFollowup: item }) =>
      item?.account === box.account && item.connection === box.connection && item.next
        ? [JSON.stringify([item.next.source, item.next.quote])]
        : [],
    ),
  );
  const additions: TodoItem[] = [];
  for (const finding of findings) {
    const item = followupSchema.parse(finding);
    if (
      item.account !== box.account ||
      item.connection !== box.connection ||
      item.scheduleId ||
      item.draft ||
      item.draftPlan ||
      item.received ||
      item.arrived ||
      item.sent ||
      item.manualColumn ||
      item.snoozedUntil ||
      item.next
    )
      throw new Error("The Mail finding is not current.");
    const task = create(item);
    if (ids.has(task.id) || assigned.has(JSON.stringify([item.source, item.quote]))) continue;
    ids.add(task.id);
    additions.push({ ...task, mailFollowup: { ...item, automatic: true, watching: true } });
  }
  return additions.length ? [...additions, ...rows] : rows;
}

const words = (quote: string) => quote.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? "";

/**
 * The model cut a saved sentence differently: the new quote is part of the saved one, or adds only a
 * few words around it. A quote that adds more may ask for something else, so it is kept.
 */
function sameRequest(saved: string, found: string) {
  const [a, b] = [words(saved), words(found)];
  if (!a || !b) return false;
  if (` ${a} `.includes(` ${b} `)) return true;
  return ` ${b} `.includes(` ${a} `) && a.split(" ").length * 3 >= b.split(" ").length * 2;
}

/** The original check identity is immutable. A later actor has its own source for replies. */
export function applyReply(
  rows: TodoItem[],
  expected: TodoItem,
  decision: ReplyDecision,
  now: string,
  create: (item: MailFollowup) => TodoItem,
) {
  const row = rows.find((candidate) => candidate.id === expected.id);
  const item = row?.mailFollowup;
  if (
    !row ||
    !item ||
    item.key !== expected.mailFollowup?.key ||
    row.revision !== expected.revision ||
    row.status !== "pending" ||
    (!item.watching && !item.draftPlan)
  )
    throw new Error("This task changed. Refresh Follow-ups.");
  const { next, received, asks } = decision;
  if (asks.some((ask) => ask.waiting_on !== "owner" || ask.thread !== item.thread)) {
    throw new Error("The follow-up belongs to a different conversation.");
  }
  // Compared with saved rows only, finished and removed ones too: one answer may list two requests
  // where one quote holds the other.
  const saved = rows.flatMap(({ mailFollowup: held }) =>
    held?.account === item.account && held.connection === item.connection
      ? [held, ...(held.next ? [held.next] : [])]
      : [],
  );
  const fresh = asks.filter(
    (ask) => !saved.some((held) => held.source === ask.source && sameRequest(held.quote, ask.quote)),
  );
  const expanded = appendFindings(rows, item, fresh, create);
  if (!received && (!next || next.source === item.next?.source || next.source === item.lastReplySource))
    return expanded;
  const changed = received
    ? {
        ...row,
        status: "done" as const,
        completedAt: now,
        mailFollowup: followupSchema.parse({
          ...item,
          received,
          watching: false,
          draft: undefined,
          draftPlan: undefined,
        }),
      }
    : {
        ...row,
        title: next!.title,
        date: next!.due_date ?? row.date,
        mailFollowup: followupSchema.parse({
          ...item,
          next,
          lastReplySource: next!.source,
          manualColumn: undefined,
          snoozedUntil: undefined,
          watching: true,
          due_date: next!.due_date ?? item.due_date,
        }),
      };
  return expanded.map((task) => (task.id === row.id ? { ...changed, updatedAt: now } : task));
}
