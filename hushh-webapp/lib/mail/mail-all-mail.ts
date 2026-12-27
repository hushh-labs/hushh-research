/**
 * All Mail: what every connected mailbox says, shown together, with each item still belonging to
 * exactly one mailbox. Pure functions over briefs the session already holds: no request, no model.
 *
 * Nothing is mixed. An item keeps its own mailbox (`origin`), every action on it (a reminder, a
 * snooze, a draft, opening its email) is taken in that mailbox, and the merged order is the same
 * order a single mailbox uses: how much it matters first, then what is due, the owner's star, the
 * newest.
 */
import type { AttentionItem, MailBrief, MailOrigin, UpdateItem } from "./mail-brief-client";
import { DISMISSALS_TO_DEMOTE, priorityTier, type ReminderRow } from "./mail-reminder-model";

/** A request due within this many days (or overdue but not stale) leads its level. */
const SOON_DAYS = 7;
/** An overdue request older than this stops leading its level. */
const STALE_OVERDUE_DAYS = 14;
const DAY_MS = 86_400_000;

const dayNumber = (date: string): number | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  return match ? Math.floor(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / DAY_MS) : null;
};
const today = (now: Date) => Math.floor(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / DAY_MS);

type Key = [number, number, number, number, number, number, string];

/** The same ordering key the private agent uses inside one mailbox, so a merged list agrees with it. */
export function attentionKey(card: AttentionItem, now: Date, demoted: boolean): Key {
  const due = card.due ? dayNumber(card.due.date) : null;
  const here = today(now);
  let bucket = 2;
  let when = 0;
  if (due !== null) {
    if (here - due > STALE_OVERDUE_DAYS) bucket = 3;
    else if (due - here <= SOON_DAYS) [bucket, when] = [0, due];
    else [bucket, when] = [1, due];
  }
  const newest = Math.max(0, ...card.evidence.map((item) => Date.parse(item.on) || 0));
  return [priorityTier(card), demoted ? 1 : 0, bucket, when, card.signals?.starred ? 0 : 1, -newest, card.id];
}

const compare = (a: readonly (number | string)[], b: readonly (number | string)[]) => {
  for (let index = 0; index < a.length; index += 1) {
    if (a[index]! < b[index]!) return -1;
    if (a[index]! > b[index]!) return 1;
  }
  return 0;
};

export type Lane<T> = { origin: MailOrigin; items: readonly T[] };

/**
 * Cards from every mailbox in one order, each marked with its mailbox. `dismissals` says, per mailbox,
 * how often the owner dismissed each person: one they keep dismissing sinks within their level.
 */
export function mergeAttention(
  lanes: readonly Lane<AttentionItem>[],
  now: Date,
  dismissals: (origin: MailOrigin) => ReadonlyMap<string, number>,
): AttentionItem[] {
  return lanes
    .flatMap((lane) => {
      const sunk = dismissals(lane.origin);
      return lane.items.map((card) => ({
        card: { ...card, origin: lane.origin },
        key: attentionKey(card, now, (sunk.get(card.person) ?? 0) >= DISMISSALS_TO_DEMOTE),
      }));
    })
    .sort((a, b) => compare(a.key, b.key))
    .map(({ card }) => card);
}

/** Updates from every mailbox: how much each matters first, then the newest. */
export function mergeUpdates(lanes: readonly Lane<UpdateItem>[]): UpdateItem[] {
  return lanes
    .flatMap((lane) => lane.items.map((item) => ({ ...item, origin: lane.origin })))
    .sort((a, b) => priorityTier(a) - priorityTier(b) || (Date.parse(b.on) || 0) - (Date.parse(a.on) || 0) || (a.id < b.id ? -1 : 1));
}

/** Reminder rows from every mailbox, by when the owner is reminded. */
export function mergeReminderRows(lanes: readonly Lane<ReminderRow>[]): ReminderRow[] {
  return lanes
    .flatMap((lane) => lane.items.map((row) => ({ ...row, origin: lane.origin })))
    .sort((a, b) => a.effectiveAt.getTime() - b.effectiveAt.getTime() || (a.key < b.key ? -1 : 1));
}

/** A finished Gmail read can have findings still waiting for verification. */
export function mailSyncComplete(brief: MailBrief): boolean {
  const { coverage } = brief;
  if (!brief.lastSyncedAt || brief.scanInProgress || brief.scanPaused ||
      coverage.initialBootstrapCompleted === false || coverage.extendingSince ||
      coverage.uncoveredGaps?.length || coverage.syncComplete === false) return false;
  // Older agents combined analysis and coverage. Only infer success when a
  // completed history position and a specific analysis failure are both present.
  return coverage.syncComplete === true || !coverage.mayBePartial ||
    (coverage.initialBootstrapCompleted === true && !!brief.incomplete?.length);
}

/**
 * One brief for the sections to draw: every mailbox's updates and reminders, and the honest sum of
 * what was read. It is incomplete or still checking when any mailbox is, so one mailbox that could
 * not be read never makes the others look finished, and never hides them.
 */
export function mergeBriefs(
  lanes: readonly { origin: MailOrigin; brief: MailBrief }[],
  attention: readonly AttentionItem[],
  updates: readonly UpdateItem[],
  unavailable = false,
): MailBrief {
  const briefs = lanes.map((lane) => lane.brief);
  const complete = !unavailable && briefs.length > 0 && briefs.every(mailSyncComplete);
  const ranges = new Set(briefs.map(({ coverage }) => coverage.historySince
    ? "date:" + coverage.historySince : "days:" + coverage.windowDays + (coverage.historyZone ?? "")));
  const starts = briefs.flatMap(b => b.coverage.coveredSince ? [b.coverage.coveredSince] : []);
  const backfills = briefs.flatMap(b => b.coverage.extendingSince ? [b.coverage.extendingSince] : []);
  const oldest = briefs.map((brief) => brief.generatedAt).sort()[0] ?? new Date(0).toISOString();
  const incomplete = [...new Set(briefs.flatMap((brief) => brief.incomplete ?? []))];
  const progress = briefs.flatMap((brief) => (brief.scanProgress ? [brief.scanProgress] : []));
  return {
    account: "all",
    generatedAt: oldest,
    lastSyncedAt: !unavailable && briefs.length && briefs.every(b => b.lastSyncedAt)
      ? Math.min(...briefs.map(b => b.lastSyncedAt!)) : null,
    ...(briefs.some((brief) => brief.scanInProgress) ? { scanInProgress: true } : {}),
    ...(briefs.some((brief) => brief.scanPaused) ? { scanPaused: true } : {}),
    ...(progress.length
      ? {
          scanProgress: {
            checked: progress.reduce((sum, row) => sum + row.checked, 0),
            total: progress.every((row) => row.total !== null) ? progress.reduce((sum, row) => sum + (row.total ?? 0), 0) : null,
          },
        }
      : {}),
    coverage: {
      messages: briefs.reduce((sum, brief) => sum + brief.coverage.messages, 0),
      windowDays: briefs.length ? Math.min(...briefs.map(b => b.coverage.windowDays)) : 0,
      mixedWindows: ranges.size > 1,
      historySince: ranges.size === 1 ? briefs[0]?.coverage.historySince : null,
      historyZone: ranges.size === 1 ? briefs[0]?.coverage.historyZone : null,
      // Only what every mailbox shown can keep.
      historyChoices: briefs[0]?.coverage.historyChoices?.filter(days => briefs.every(b => b.coverage.historyChoices?.includes(days))),
      initialBootstrapCompleted: briefs.every(b => b.coverage.initialBootstrapCompleted !== false),
      coveredSince: !unavailable && starts.length && starts.length === briefs.length ? Math.max(...starts) : null,
      extendingSince: backfills.length ? Math.min(...backfills) : null,
      uncoveredGaps: briefs.flatMap(b => b.coverage.uncoveredGaps ?? []),
      syncComplete: complete,
      mayBePartial: unavailable || briefs.some((brief) => brief.coverage.mayBePartial),
    },
    attention: [...attention],
    updates: [...updates],
    reminders: briefs.flatMap((brief) => brief.reminders),
    ...(briefs.some((brief) => brief.closedReminders?.length)
      ? { closedReminders: briefs.flatMap((brief) => brief.closedReminders ?? []) }
      : {}),
    ...(incomplete.length ? { incomplete } : {}),
    ...(briefs.some((brief) => brief.verification)
      ? {
          verification: {
            threads: briefs.reduce((sum, brief) => sum + (brief.verification?.threads ?? 0), 0),
            recovering: briefs.some((brief) => brief.verification?.recovering),
          },
        }
      : {}),
  };
}
