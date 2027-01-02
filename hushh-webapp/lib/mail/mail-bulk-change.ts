import type { ChangeFailure, ChangeOutcome, ChangeTarget, MailInboxChanges } from "./mail-inbox-changes";
import { MAIL_PAGE_SIZE, type MailInboxAction } from "./mail-inbox-model";

/**
 * What one conversation costs in Gmail's own units: finding it, then, for the three that move it in or out of
 * the Inbox or Trash, noting where its messages were, so Undo puts back exactly those, then the change.
 */
const UNITS: Record<MailInboxAction, number> = {
  archive: 70, unarchive: 70, trash: 80, untrash: 120, mark_read: 30, mark_unread: 30, star: 30, unstar: 30,
};
/** Gmail allows 6,000 a minute for one mailbox. The rest is left for the owner to go on reading. */
const UNITS_A_MINUTE = 5_000;
/** Undo of a Trash notes nothing: what it puts back was noted by the Trash itself. */
const unitsOf = (action: MailInboxAction, undoing: boolean) => (undoing && action === "untrash" ? UNITS.trash : UNITS[action]);
const costMs = (action: MailInboxAction, count: number, undoing = false) => (count * unitsOf(action, undoing) * 60_000) / UNITS_A_MINUTE;
const boxOf = ({ box }: ChangeTarget) => JSON.stringify([box.account, box.connection]);

/** The items in the groups they are sent in: up to 50 of one mailbox. */
function batchesOf(items: readonly ChangeTarget[]): ChangeTarget[][] {
  const groups = new Map<string, ChangeTarget[]>();
  for (const item of items) groups.set(boxOf(item), [...(groups.get(boxOf(item)) ?? []), item]);
  return [...groups.values()].flatMap((group) =>
    Array.from({ length: Math.ceil(group.length / MAIL_PAGE_SIZE) }, (_, at) => group.slice(at * MAIL_PAGE_SIZE, (at + 1) * MAIL_PAGE_SIZE)));
}

/** About how many minutes this takes, or 0 for less than one. */
export function bulkMinutes(action: MailInboxAction, items: readonly ChangeTarget[]): number {
  const batches = batchesOf(items);
  // Nothing waits after the last of each mailbox.
  const ms = batches.reduce((sum, batch, at) => sum + (batches[at + 1] && boxOf(batches[at + 1]![0]!) === boxOf(batch[0]!) ? costMs(action, batch.length) : 0), 0);
  return Math.round(ms / 60_000);
}

export type BulkOutcome = {
  done: ChangeTarget[];
  /** Refused by Gmail, or not confirmed when `why` is "unknown". */
  failed: ChangeTarget[];
  /** Never asked for: it was stopped first. */
  left: ChangeTarget[];
  why: ChangeFailure | null;
};

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (ms <= 0 || signal.aborted) return resolve();
  const end = () => { window.clearTimeout(timer); signal.removeEventListener("abort", end); resolve(); };
  const timer = window.setTimeout(end, ms);
  signal.addEventListener("abort", end);
});

/**
 * One change to many conversations, one group at a time and no faster than Gmail allows. It stops when
 * the owner stops it, when an answer was lost, and when Gmail refused a whole group. A group already on
 * its way is always waited for, so what is reported is what happened.
 */
export async function changeMany(
  changes: MailInboxChanges, action: MailInboxAction, items: readonly ChangeTarget[], signal: AbortSignal, onProgress: (done: number, batch: ChangeOutcome) => void, undoing = false,
): Promise<BulkOutcome> {
  const outcome: BulkOutcome = { done: [], failed: [], left: [], why: null };
  const freeAt = new Map<string, number>();
  const batches = batchesOf(items);
  while (batches.length) {
    const batch = batches[0]!;
    const box = boxOf(batch[0]!);
    await pause((freeAt.get(box) ?? 0) - Date.now(), signal);
    if (signal.aborted) break;
    freeAt.set(box, Date.now() + costMs(action, batch.length, undoing));
    batches.shift();
    const result = await changes.run(action, batch, undefined, undoing);
    const { done, failed, why } = result;
    outcome.done.push(...done);
    outcome.failed.push(...failed);
    if (why && outcome.why !== "unknown") outcome.why = why;
    onProgress(outcome.done.length, result);
    if (why === "unknown" || !done.length) break;
  }
  outcome.left = batches.flat();
  return outcome;
}
