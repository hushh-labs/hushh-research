import type { InboxItem } from "./mail-inbox-list";
import { MAIL_PAGE_SIZE, undoOf, type MailInboxAction } from "./mail-inbox-model";
import {
  MailChangePermissionError,
  MailInboxNotAvailableError,
  MailInboxService,
  MailOutcomeUnknownError,
} from "@/lib/services/mail-inbox-service";
import { subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

type Effect = { gone?: boolean; archived?: boolean; unread?: boolean; starred?: boolean };
/** What was changed, and the message the conversation was shown by at that moment. */
type Change = Effect & { source: string; at: number; settledAt?: number };
/** Why a change did not happen. `unknown` is the only one where Gmail may have applied it. */
export type ChangeFailure = "permission" | "outdated" | "unknown" | "failed";
/** What a change needs to know of a conversation. One chosen without being read is known by no more than this. */
export type ChangeTarget = Pick<InboxItem, "source" | "thread_ref" | "received_at" | "box">;
export type ChangeOutcome = { done: ChangeTarget[]; failed: ChangeTarget[]; why: ChangeFailure | null };

const effects: Record<MailInboxAction, Effect> = {
  archive: { archived: true }, unarchive: { archived: false }, trash: { gone: true }, untrash: { gone: false },
  star: { starred: true }, unstar: { starred: false }, mark_read: { unread: false }, mark_unread: { unread: true },
};
const at = (item: ChangeTarget) => Date.parse(item.received_at ?? "") || 0;
/**
 * The Inbox and a search can show one conversation by different messages, so a change belongs to the
 * conversation. Mail that came after it is news: it is shown as it was read.
 */
const covers = (change: Change, item: ChangeTarget) => change.source === item.source || at(item) <= change.at;
/** Gmail's list can trail a change by a moment, so an answer that began this soon after one is not newer than it. */
const SETTLING_MS = 30_000;

function whyOf(error: unknown): ChangeFailure {
  if (error instanceof MailChangePermissionError) return "permission";
  if (error instanceof MailInboxNotAvailableError) return "outdated";
  return error instanceof MailOutcomeUnknownError ? "unknown" : "failed";
}

/**
 * What the owner changed, laid over what was read, so every list shows it at once. A change Gmail refused
 * or did not confirm is taken back. Changes to one conversation are sent in the order they were made.
 */
export class MailInboxChanges {
  private changes = new Map<string, Change>();
  /** What Gmail has confirmed of a conversation while changes to it are still on their way. */
  private confirmed = new Map<string, Change | undefined>();
  /** When the read that gave each row began. One list may be newer than another. */
  private readAt = new WeakMap<ChangeTarget, number>();
  private jobs = new Map<string, Promise<ChangeOutcome>>();
  private listeners = new Set<() => void>();
  private revision = 0;

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  readonly snapshot = () => this.revision;

  /** The conversation as it stands now, or null once it left the list. Some lists keep archived mail, and Trash loses what was restored instead of what was deleted. Starred loses what has no star any more. */
  readonly view = (item: InboxItem, keepsArchived = false, inTrash = false, onlyStarred = false): InboxItem | null => {
    const change = this.changes.get(item.thread_ref);
    if (!change || !this.applies(change, item)) return item;
    if ((inTrash ? change.gone === false : change.gone) || (change.archived && !keepsArchived) || (onlyStarred && change.starred === false)) return null;
    return { ...item, unread: change.unread ?? item.unread, starred: change.starred ?? item.starred };
  };

  /** Remembers how new these rows are. A row read before a change keeps it, whatever another list has read since. */
  readonly settle = (items: readonly InboxItem[], startedAt: number) => {
    for (const item of items) this.readAt.set(item, startedAt);
  };

  /** Mail read after a change settled already includes it, so the newer answer wins. */
  private applies(change: Change, item: ChangeTarget) {
    return covers(change, item) && !(change.settledAt && change.settledAt + SETTLING_MS < (this.readAt.get(item) ?? 0));
  }

  readonly run = (action: MailInboxAction, items: readonly ChangeTarget[], after?: Promise<ChangeOutcome>, undoing = Boolean(after)): Promise<ChangeOutcome> => {
    const effect = effects[action];
    const over = (previous: Change | undefined, item: ChangeTarget, settledAt?: number): Change =>
      ({ ...(previous && this.applies(previous, item) ? previous : undefined), ...effect, source: item.source, at: at(item), settledAt });
    const earlier = items.flatMap((item) => this.jobs.get(item.thread_ref) ?? []);
    for (const item of items) {
      const previous = this.changes.get(item.thread_ref);
      if (!this.jobs.has(item.thread_ref)) this.confirmed.set(item.thread_ref, previous);
      this.changes.set(item.thread_ref, over(previous, item));
    }
    this.emit();

    const job = this.send(action, items, earlier, undoing, after).then((outcome) => {
      for (const item of items) {
        if (!outcome.failed.includes(item)) this.confirmed.set(item.thread_ref, over(this.confirmed.get(item.thread_ref), item, Date.now()));
        // A later change to the same conversation decides what it shows.
        if (this.jobs.get(item.thread_ref) !== job) continue;
        this.jobs.delete(item.thread_ref);
        const known = this.confirmed.get(item.thread_ref);
        this.confirmed.delete(item.thread_ref);
        if (known) this.changes.set(item.thread_ref, known);
        else this.changes.delete(item.thread_ref);
      }
      this.emit();
      return outcome;
    });
    for (const item of items) this.jobs.set(item.thread_ref, job);
    return job;
  };

  /** Puts back what a change did, and only what Gmail confirmed of it. */
  readonly undo = (action: MailInboxAction, items: readonly ChangeTarget[], change: Promise<ChangeOutcome>) =>
    this.run(undoOf[action], items, change);

  private emit() {
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }

  private async send(
    action: MailInboxAction,
    items: readonly ChangeTarget[],
    earlier: readonly Promise<ChangeOutcome>[],
    undoing: boolean,
    after?: Promise<ChangeOutcome>,
  ): Promise<ChangeOutcome> {
    await Promise.allSettled(earlier);
    const targets = after ? (await after).done : items;
    // Leaving Mail does not take back a change the owner made. Locking the vault stops one not yet confirmed.
    const controller = new AbortController();
    const release = subscribeVaultSessionEpoch(() => controller.abort());
    const outcome: ChangeOutcome = { done: [], failed: [], why: null };
    const groups = new Map<string, ChangeTarget[]>();
    for (const item of targets) {
      const key = JSON.stringify([item.box.account, item.box.connection]);
      groups.set(key, [...(groups.get(key) ?? []), item]);
    }
    const batches = [...groups.values()].flatMap((group) =>
      Array.from({ length: Math.ceil(group.length / MAIL_PAGE_SIZE) }, (_, index) => group.slice(index * MAIL_PAGE_SIZE, (index + 1) * MAIL_PAGE_SIZE)));
    try {
      await Promise.all(batches.map(async (batch) => {
        try {
          const { failed } = await MailInboxService.act(batch[0]!.box, action, batch.map((item) => item.source), controller.signal, undoing);
          const refused = new Set(failed);
          for (const item of batch) (refused.has(item.source) ? outcome.failed : outcome.done).push(item);
          if (failed.length) outcome.why ??= "failed";
        } catch (error) {
          outcome.failed.push(...batch);
          // Not knowing matters most: it is the one case where the owner has to look.
          const why = whyOf(error);
          if (outcome.why !== "unknown") outcome.why = why;
        }
      }));
    } finally {
      release();
    }
    return outcome;
  }
}
