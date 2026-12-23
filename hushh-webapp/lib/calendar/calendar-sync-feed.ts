import { GoogleCalendarService } from "@/lib/services/google-calendar-service";

/** Never ask the same account again sooner than this, however many surfaces ask. */
export const SYNC_MIN_INTERVAL_MS = 60_000;
/** Visible Calendar workspaces check this often. The server scheduler keeps the cursor fresh in between. */
export const SYNC_POLL_MS = 5 * 60_000;
/** After a failure, wait this long, doubling to the cap. */
export const SYNC_FAILURE_BACKOFF_MS = 5 * 60_000;
export const SYNC_FAILURE_BACKOFF_CAP_MS = 30 * 60_000;

type Entry = { seq: number | null; inflight: Promise<SyncOutcome> | null; lastRunAt: number; failures: number };
export type SyncOutcome = "baseline" | "changed" | "unchanged" | "skipped" | "failed";

const entries = new Map<string, Entry>();

export function resetCalendarSyncFeed(): void {
  entries.clear();
}

type Options = {
  userId: string;
  accountId: string;
  getIdToken: () => Promise<string>;
  /** Called once when the feed reports changes after the position this session already saw. */
  onChanged: () => void;
  /** Record the server position without triggering a refresh (used on initial mount after a live load). */
  baselineOnly?: boolean;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  now?: () => number;
  sync?: typeof GoogleCalendarService.sync;
};

function nextAllowedAt(entry: Entry): number {
  const wait = entry.failures === 0
    ? SYNC_MIN_INTERVAL_MS
    : Math.min(SYNC_FAILURE_BACKOFF_CAP_MS, SYNC_FAILURE_BACKOFF_MS * 2 ** (entry.failures - 1));
  return entry.lastRunAt + wait;
}

/**
 * Bring one account's change feed up to date and tell the page when it moved.
 *
 * The first answer in a session only records the position: the page has just loaded the
 * current schedule, so nothing is refreshed. Later answers that moved the position publish
 * one refresh. One request per account at a time, a minimum gap between requests, and a
 * growing wait after failures; the feed names changes, Google stays authoritative for content.
 */
export function runCalendarSync(options: Options): Promise<SyncOutcome> {
  const now = options.now ?? Date.now;
  const key = `${options.userId}:${options.accountId}`;
  let entry = entries.get(key);
  if (!entry) {
    entry = { seq: null, inflight: null, lastRunAt: Number.NEGATIVE_INFINITY, failures: 0 };
    entries.set(key, entry);
  }
  if (entry.inflight) return entry.inflight;
  if (now() < nextAllowedAt(entry)) return Promise.resolve("skipped");
  const state = entry;
  state.lastRunAt = now();
  const call = options.sync ?? GoogleCalendarService.sync.bind(GoogleCalendarService);
  const run = (async (): Promise<SyncOutcome> => {
    try {
      const idToken = await options.getIdToken();
      if (options.signal?.aborted || options.isCurrent?.() === false) return "skipped";
      const known = state.seq;
      // The first call asks after a position nobody has, so it learns where the feed stands without replaying it.
      const result = await call({
        firebaseIdToken: idToken,
        accountId: options.accountId,
        sinceSeq: known ?? Number.MAX_SAFE_INTEGER,
        run: true,
        signal: options.signal,
        isEffectCurrent: options.isCurrent,
      });
      if (options.signal?.aborted || options.isCurrent?.() === false) return "skipped";
      if (result.sync?.state === "failed") {
        state.failures += 1;
        return "failed";
      }
      state.failures = 0;
      if (result.sync?.state === "gone" || result.sync?.state === "busy") return "unchanged";
      if (known === null || result.change_seq < known || options.baselineOnly) {
        // First answer, startup baseline, or feed restarted:
        // learn the current position without aborting or refreshing a page that just loaded live.
        state.seq = result.change_seq;
        return "baseline";
      }
      if (result.change_seq > known) {
        state.seq = result.change_seq;
        options.onChanged();
        return "changed";
      }
      return "unchanged";
    } catch {
      if (options.signal?.aborted) return "skipped";
      state.failures += 1;
      return "failed";
    } finally {
      state.inflight = null;
    }
  })();
  state.inflight = run;
  return run;
}
