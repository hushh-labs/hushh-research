import { CacheService } from "@/lib/services/cache-service";
import { readCalendarActivity } from "@/lib/services/calendar-insights-activity-service";
import type { CalendarInvitationsResponse } from "@/lib/services/google-calendar-service";
import { coalescedInsightsRead, insightsResourceKey, insightsSnapshot, storeInsightsSnapshot } from "./calendar-insights-resource";
import { invitationResourceKey } from "./calendar-invitations-resource";
import { readInvitationHolds, readInvitations, type InvitationWindow } from "./calendar-invitation-reads";
import type { InvitationCheck, InvitationHold } from "./calendar-invitation-model";
import type { EmailMeeting } from "./calendar-invitation-email";
import { dayBounds } from "./calendar-schedule-model";

/**
 * Warm reads for the Calendar tabs.
 *
 * Schedule is read first. As soon as it has painted, the other two tabs are read quietly in the background and
 * remembered, so Invitations and Insights open on real data instead of a skeleton. Everything here is memory
 * only (the CacheService), keyed by owner, account, zone and window, and is dropped by the same signals that
 * already drop the rest of Calendar: a confirmed change (`notifyCalendarChanged`), the vault session ending, and
 * the signed-in owner changing. Nothing is written to disk.
 */

// ---- Invitations -----------------------------------------------------------------------------------------------

export type LoadedInvitations = CalendarInvitationsResponse & { custody: "private" | "shared"; window: InvitationWindow };
export type InvitationOffers = { open: Map<string, InvitationHold>; offersEnabled: boolean };
export type InvitationSnapshot = { data: LoadedInvitations; offers: InvitationOffers; checks: Record<string, InvitationCheck | "failed">; email: EmailMeeting[] };

export const INVITATION_SNAPSHOT_TTL = 60_000;
const WINDOW_DAYS = 60;
/** What the server reads in one go is at most 93 days; stay well inside it. */
const MAX_WINDOW_MS = 90 * 86_400_000;

/**
 * One read covers the next 60 days, so moving between those days is instant. A day outside it (an earlier day, or
 * one far ahead) reads its own window, never more than the server allows. The board and the warm-up share this so
 * they always agree on the key.
 */
export function invitationWindow(today: string, date: string, zone: string): InvitationWindow {
  const first = dayBounds(today, zone).start, chosen = dayBounds(date, zone);
  let start = Math.min(first, chosen.start), end = Math.max(first + WINDOW_DAYS * 86_400_000, chosen.end);
  if (end - start > MAX_WINDOW_MS) { start = chosen.start; end = start + WINDOW_DAYS * 86_400_000; }
  return { startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString() };
}

export function invitationBoardKey(userId: string, params: { accountId: string; accountEmail?: string | null; zone: string; window: InvitationWindow; connectionRevision?: number }) {
  return invitationResourceKey(userId, ["board", params.accountId, params.accountEmail?.toLowerCase(), params.zone, params.window.startAt, params.window.endAt, params.connectionRevision]);
}

const invitationFlights = new Map<string, Promise<void>>();

/** A read of this key already on its way (a warm-up), so the board waits for it instead of asking twice. */
export function pendingInvitationRead(key: string): Promise<void> | null {
  return invitationFlights.get(key) ?? null;
}

/** Read and remember one account's invitations. Identical concurrent requests share one read. */
export function warmInvitations(params: {
  userId: string; accountId: string; accountEmail: string | null; zone: string; today: string; connectionRevision?: number;
  getIdToken: () => Promise<string>; signal: AbortSignal; isCurrent: () => boolean;
}): Promise<void> {
  const window = invitationWindow(params.today, params.today, params.zone);
  const key = invitationBoardKey(params.userId, { ...params, window });
  if (CacheService.getInstance().peek(key)?.isFresh) return Promise.resolve();
  const running = invitationFlights.get(key);
  if (running) return running;
  const flight = (async () => {
    const firebaseIdToken = await params.getIdToken();
    if (!params.isCurrent()) return;
    const auth = { firebaseIdToken, signal: params.signal, isEffectCurrent: params.isCurrent };
    const [list, offers] = await Promise.all([
      readInvitations({ ...auth, ...window, timeZone: params.zone, accountId: params.accountId, accountEmail: params.accountEmail }),
      // A hold that cannot be read is never invented: the invitation just shows as needing a reply.
      readInvitationHolds({ ...auth, accountId: params.accountId }).catch(() => ({ open: new Map<string, InvitationHold>(), offersEnabled: false })),
    ]);
    if (!params.isCurrent()) return;
    CacheService.getInstance().set<InvitationSnapshot>(key, { data: { ...list, window }, offers, checks: {}, email: [] }, INVITATION_SNAPSHOT_TTL);
  })().finally(() => { if (invitationFlights.get(key) === flight) invitationFlights.delete(key); });
  invitationFlights.set(key, flight);
  return flight;
}

// ---- Insights --------------------------------------------------------------------------------------------------

export type ActivityPage = Awaited<ReturnType<typeof readCalendarActivity>>;
export type ActivityMode = "activity" | "history";

type ActivityKeyParams = {
  userId: string; accountId: string; mode: ActivityMode; today: string; zone: string;
  /** The owner's sign-in and vault generations, and the account's grant: a different one never shares an answer. */
  ownerGeneration: number | undefined; epoch: unknown; grant: unknown;
};

/** The first page of one account's activity or history. Later pages are never remembered. */
export function activityPageKey(params: ActivityKeyParams) {
  return insightsResourceKey(params.userId, ["activity-page", params.accountId, params.mode, params.today, params.zone, params.ownerGeneration, params.epoch, params.grant]);
}

export const rememberedActivityPage = (key: string) => insightsSnapshot<ActivityPage>(key);

/**
 * Read the first page of an account's activity and remember it. A read of the same key already in flight (the
 * warm-up, or the tab itself) is shared rather than repeated.
 */
export async function readActivityPage(params: {
  key: string; accountId: string; accountEmail: string | null; today: string; zone: string; mode: ActivityMode;
  getIdToken: () => Promise<string>; signal: AbortSignal;
}): Promise<ActivityPage> {
  const page = await coalescedInsightsRead(params.key, params.signal, signal => readCalendarActivity({
    accountId: params.accountId, accountEmail: params.accountEmail, today: params.today, timeZone: params.zone,
    getIdToken: params.getIdToken, signal, mode: params.mode,
  }));
  // Only a whole answer is remembered: a partial one would put its warning on screen again the next time Insights
  // opens, before the fresh read can replace it.
  if (page.complete !== false && page.memory_complete !== false) storeInsightsSnapshot(params.key, page);
  return page;
}

/** Warm one page in the background, unless a fresh copy is already remembered. */
export async function warmActivityPage(params: Parameters<typeof readActivityPage>[0]): Promise<void> {
  if (CacheService.getInstance().peek(params.key)?.isFresh) return;
  await readActivityPage(params);
}
