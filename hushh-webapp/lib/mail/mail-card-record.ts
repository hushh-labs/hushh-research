import { MailFollowupsService, type KnownPromise } from "@/lib/services/mail-followups-service";
import {
  TodoListPkmService as tasks,
  type TodoItem,
  type TodoListState,
  type TodoWriteParams,
} from "@/lib/services/todo-list-pkm-service";
import type { FollowupMailbox, MailFollowup } from "./mail-followup-model";

type Draft = NonNullable<MailFollowup["draft"]>;
type Reader = Pick<typeof MailFollowupsService, "track">;

/** The email a reply was asked for on: its follow-up, or what One found in it, so nothing asks a model again. */
export type MailCardTarget = { source: string; expectation: string } & ({ task: TodoItem } | { known: KnownPromise });

const NOT_SAVED = "Your draft could not be saved.";

/** The one open Task already tracking this exact email, so a draft is attached to it and nothing is created twice. */
export function trackedFor(rows: readonly TodoItem[], box: Pick<FollowupMailbox, "account" | "connection">, source: string, quote: string) {
  return rows.find(({ status, mailFollowup: item }) =>
    status === "pending" && item?.connection === box.connection && item.account === box.account &&
    ((item.source === source && item.quote === quote) || (item.next?.source === source && item.next.quote === quote)));
}

/** Keeps a draft on its follow-up, which is created when there is none yet. Returns that Task as it is stored now. */
export async function keepDraftOnCard(
  session: TodoWriteParams, box: FollowupMailbox, target: MailCardTarget, draft: Draft, signal: AbortSignal, mail: Reader = MailFollowupsService,
): Promise<{ task: TodoItem; saved: TodoListState }> {
  const { tasks: rows } = await tasks.load(session);
  signal.throwIfAborted();
  let task: TodoItem | undefined;
  if ("task" in target) {
    task = rows.find((row) => row.id === target.task.id);
    if (task && task.mailFollowup?.draft?.body !== target.task.mailFollowup?.draft?.body)
      throw new Error("This draft was changed somewhere else, so it was not saved. Close it and open it again.");
  } else {
    task = trackedFor(rows, box, target.source, target.known.quote);
    if (!task) {
      const quotes = rows.flatMap(({ mailFollowup: item }) =>
        item?.source === target.source && item.connection === box.connection ? [item.quote] : []);
      const found = await mail.track(box, target.source, target.expectation, signal, quotes, target.known);
      signal.throwIfAborted();
      if (found.account !== box.account || found.connection !== box.connection || found.source !== target.source)
        throw new Error("The mailbox changed. Open the email again.");
      const tracked = await tasks.trackMail(session, { ...found, draft });
      if (!tracked.success) throw new Error(NOT_SAVED);
      const saved = await tasks.load(session);
      task = saved.tasks.find(({ mailFollowup: item }) =>
        item?.key === found.key && item.account === box.account && item.connection === box.connection && item.source === found.source);
      const stored = task?.mailFollowup?.draft;
      if (task && stored && stored.to === draft.to && stored.subject === draft.subject && stored.body === draft.body) return { task, saved };
    }
  }
  if (!task) throw new Error(NOT_SAVED);
  const { id } = task;
  const kept = await tasks.updateMail(session, task, { draft });
  if (!kept.success) throw new Error(NOT_SAVED);
  const saved = await tasks.load(session);
  task = saved.tasks.find((row) => row.id === id);
  if (!task) throw new Error(NOT_SAVED);
  return { task, saved };
}

/** Deletes the draft kept on a follow-up. The follow-up stays, and its row no longer has a draft to review. */
export async function removeDraftFromCard(session: TodoWriteParams, box: FollowupMailbox, target: MailCardTarget, draft: Draft): Promise<TodoListState> {
  const held = await tasks.load(session);
  const task = "task" in target ? held.tasks.find((row) => row.id === target.task.id) : trackedFor(held.tasks, box, target.source, target.known.quote);
  if (!task?.mailFollowup?.draft) return held;
  if (task.mailFollowup.draft.body !== draft.body)
    throw new Error("This draft was changed somewhere else, so it was not deleted. Close it and open it again.");
  const { id } = task;
  // Whatever the answer was, what is stored now says what happened.
  await tasks.updateMail(session, task, { draft: undefined }).catch(() => undefined);
  const saved = await tasks.load(session).catch(() => { throw new Error("We could not confirm this draft was deleted. Check Follow-ups."); });
  if (saved.tasks.find((row) => row.id === id)?.mailFollowup?.draft) throw new Error("This draft was not deleted. Try again.");
  return saved;
}

/**
 * Puts a confirmed send on its card: the owner's reply settles what they owed, and a follow-up that asks
 * someone waits for them. This is bookkeeping, so it is retried quietly and never reads as a failed send.
 * Answers null when it could not be saved.
 */
export async function recordSentOnCard(
  session: TodoWriteParams, box: FollowupMailbox, target: MailCardTarget, draft: Draft,
  sent: { source: string | null; at: string; keepOpen: boolean }, mail: Reader = MailFollowupsService,
): Promise<TodoListState | null> {
  const { signal } = new AbortController();
  for (const pause of [0, 600, 1500]) {
    if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
    try {
      // The current row, not the one on screen: a refresh may have moved its revision.
      const task = "task" in target
        ? (await tasks.load(session)).tasks.find((row) => row.id === target.task.id) ?? target.task
        : (await keepDraftOnCard(session, box, target, draft, signal, mail)).task;
      const recorded = await tasks.updateMail(session, task, {
        sent: { ...(sent.source ? { source: sent.source } : {}), at: sent.at }, ...(sent.keepOpen ? { keepOpen: true as const } : {}),
      });
      if (recorded.success) return await tasks.load(session);
    } catch { /* Tried again below. */ }
  }
  return null;
}

/** Says when a draft kept on a card is from an earlier day. One written today needs no words. */
export function draftAge({ draftedAt }: Pick<Draft, "draftedAt">): string {
  if (!draftedAt) return "Drafted earlier. The conversation may have moved on.";
  const day = new Date(draftedAt);
  if (day.toDateString() === new Date().toDateString()) return "";
  return `Drafted ${day.toLocaleDateString(undefined, { month: "short", day: "numeric" })}. The conversation may have moved on.`;
}
