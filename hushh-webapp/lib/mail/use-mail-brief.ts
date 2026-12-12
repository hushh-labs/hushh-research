"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import {
  fetchMailBrief,
  fetchMailCompleted,
  type BriefStage,
  type MailBrief,
  type MailCompleted,
  type ScanWindowDays,
} from "@/lib/mail/mail-brief-client";
import {
  MailOverviewError,
  type MailOverviewReason,
} from "@/lib/mail/mail-overview-client";
import { CacheService } from "@/lib/services/cache-service";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

const CACHE_PREFIX = "mail_overview_";
const CACHE_TTL_MS = 10 * 60_000;
/** A returning tab revalidates after this long, so the brief is never silently old. */
const REVALIDATE_AFTER_MS = 60_000;

// Credential changes purge protected display information synchronously. The
// brief lives in memory only, never in device storage.
subscribeVaultSessionEpoch(() => CacheService.getInstance().invalidatePattern(CACHE_PREFIX));

/** Failures that mean this account's mail cannot be shown: the old items are dropped. */
const ACCESS_LOSS: ReadonlySet<MailOverviewReason> = new Set([
  "auth_missing",
  "connect_required",
  "reconnect_required",
  "account_changed",
  "unavailable",
  "private_runtime",
]);

export type BriefPart<T> = {
  /** `idle` until the first read is asked for. */
  status: "idle" | "loading" | "ready" | "error";
  data: T | null;
  error: MailOverviewError | null;
  /** Data is on screen and a newer read is under way. */
  refreshing: boolean;
  /** When the last successful read finished. Failures never move it. */
  fetchedAt: number;
};

const EMPTY: BriefPart<never> = {
  status: "idle",
  data: null,
  error: null,
  refreshing: false,
  fetchedAt: 0,
};

type Cached = { brief: MailBrief | null; completed: MailCompleted | null; briefAt: number; completedAt: number };

export type MailBriefState = {
  brief: BriefPart<MailBrief>;
  /** The step the hub is on while the brief is being built; `null` once it is answered or when nothing is loading. */
  stage: BriefStage | null;
  completed: BriefPart<MailCompleted>;
  refresh: () => void;
  /** Answer "how far back should One look?" for this mailbox. Only the first answer counts. */
  chooseScanWindow: (days: ScanWindowDays) => void;
};

function cacheKey(userId: string, scope: string): string {
  return `${CACHE_PREFIX}${userId}_brief_${scope}`;
}

function failure(error: unknown): MailOverviewError {
  return error instanceof MailOverviewError ? error : new MailOverviewError("unknown", { cause: error });
}

/** What needs the owner, what changed, and what is confirmed done, for one mailbox. */
export function useMailBrief(input: {
  userId: string | null;
  /** A stable key for the connected mailbox, used for isolation and the cache. */
  accountKey: string | null;
  /** The Google account the screen is showing; the server refuses any other. */
  expectedAccount: string | null;
  vaultOwnerToken: string | null;
  connected: boolean;
  /** The Overview or Follow-ups tab is showing. */
  active: boolean;
}): MailBriefState {
  const { userId, accountKey, expectedAccount, vaultOwnerToken, connected, active } = input;
  const ready = Boolean(connected && userId && accountKey && vaultOwnerToken);
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, snapshotVaultSessionEpoch);
  const scope = JSON.stringify([userId, accountKey, expectedAccount, ready, epoch]);
  const cachedNow = useCallback((): Cached | null => {
    if (!ready || !userId || !accountKey) return null;
    return CacheService.getInstance().peek<Cached>(cacheKey(userId, accountKey))?.data ?? null;
  }, [ready, userId, accountKey]);

  const [state, setState] = useState<{
    scope: string;
    brief: BriefPart<MailBrief>;
    completed: BriefPart<MailCompleted>;
  }>(() => {
    const cached = cachedNow();
    return {
      scope,
      brief: cached?.brief
        ? { ...EMPTY, status: "ready", data: cached.brief, fetchedAt: cached.briefAt }
        : EMPTY,
      completed: cached?.completed
        ? { ...EMPTY, status: "ready", data: cached.completed, fetchedAt: cached.completedAt }
        : EMPTY,
    };
  });
  const [stage, setStage] = useState<BriefStage | null>(null);
  const flight = useRef<{ scope: string; controller: AbortController } | null>(null);
  const latestScope = useRef(scope);
  latestScope.current = scope;
  // The owner's answer belongs to the mailbox it was given for. It is sent until the hub reports the
  // window no longer needs one (it saved it), then forgotten.
  const windowChoice = useRef<{ scope: string; days: ScanWindowDays } | null>(null);

  // A different owner, mailbox or account never inherits what the last one showed.
  if (state.scope !== scope) {
    const cached = cachedNow();
    setState({
      scope,
      brief: cached?.brief
        ? { ...EMPTY, status: "ready", data: cached.brief, fetchedAt: cached.briefAt }
        : EMPTY,
      completed: cached?.completed
        ? { ...EMPTY, status: "ready", data: cached.completed, fetchedAt: cached.completedAt }
        : EMPTY,
    });
  }

  const load = useCallback(() => {
    if (!ready || flight.current?.scope === scope) return;
    flight.current?.controller.abort();
    const controller = new AbortController();
    flight.current = { scope, controller };
    const token = vaultOwnerToken as string;
    const answer = windowChoice.current?.scope === scope ? windowChoice.current.days : null;
    const auth = { vaultOwnerToken: token, expectedAccount, signal: controller.signal };
    const current = () => latestScope.current === scope && isVaultSessionEpochCurrent(epoch) && !controller.signal.aborted;
    const begin = <T,>(part: BriefPart<T>): BriefPart<T> => ({
      ...part,
      status: part.data ? "ready" : "loading",
      refreshing: Boolean(part.data),
      error: null,
    });
    setState((value) => ({ ...value, brief: begin(value.brief), completed: begin(value.completed) }));
    setStage(null);

    const settle = <T extends { account: string }>(
      pick: "brief" | "completed",
      read: Promise<T>,
    ): Promise<void> =>
      read
        .then((data) => {
          if (!current()) return;
          // An answer from another account is never shown, whatever it contains.
          if (expectedAccount && data.account !== expectedAccount) {
            throw new MailOverviewError("account_changed");
          }
          const fetchedAt = Date.now();
          if (pick === "brief" && windowChoice.current?.scope === scope && !(data as unknown as MailBrief).window?.needed) {
            windowChoice.current = null;
          }
          const cacheable = cachedNow();
          if (userId && accountKey) {
            CacheService.getInstance().set<Cached>(
              cacheKey(userId, accountKey),
              {
                brief: pick === "brief" ? (data as unknown as MailBrief) : (cacheable?.brief ?? null),
                completed:
                  pick === "completed" ? (data as unknown as MailCompleted) : (cacheable?.completed ?? null),
                briefAt: pick === "brief" ? fetchedAt : (cacheable?.briefAt ?? 0),
                completedAt: pick === "completed" ? fetchedAt : (cacheable?.completedAt ?? 0),
              },
              CACHE_TTL_MS,
            );
          }
          setState((value) => ({
            ...value,
            [pick]: { status: "ready", data, error: null, refreshing: false, fetchedAt },
          }));
        })
        .catch((raw: unknown) => {
        if (!current()) return;
        const error = failure(raw);
        if (error.reason === "aborted") return;
        const loss = ACCESS_LOSS.has(error.reason);
        if (loss) {
          controller.abort();
          if (userId && accountKey) CacheService.getInstance().invalidate(cacheKey(userId, accountKey));
          const denied = { ...EMPTY, status: "error" as const, error };
          setState({ scope, brief: denied, completed: denied });
          return;
        }
        setState((value) => {
          const part = value[pick] as BriefPart<unknown>;
          return {
            ...value,
            [pick]: {
              status: "error",
              data: part.data,
              error,
              refreshing: false,
              // A failed read never claims fresher mail than what is on screen.
              fetchedAt: part.fetchedAt,
            },
          };
        });
      });

    void Promise.all([
      settle("brief", fetchMailBrief({ ...auth, scanWindowDays: answer, onStage: (step) => { if (current()) setStage(step); } })),
      settle("completed", fetchMailCompleted(auth)),
    ]).finally(() => {
      if (flight.current?.controller === controller) {
        flight.current = null;
        setStage(null);
      }
    });
  }, [ready, scope, epoch, vaultOwnerToken, expectedAccount, userId, accountKey, cachedNow]);

  // Read when the tab shows and nothing recent is held; never while it is hidden.
  useEffect(() => {
    if (!ready || !active) return;
    const newest = Math.min(
      state.brief.fetchedAt || 0,
      state.completed.fetchedAt || 0,
    );
    if (!newest || Date.now() - newest > REVALIDATE_AFTER_MS) load();
    // `state` is read only to decide whether a read is due; a finished read must not restart one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, active, scope, load]);

  // Leaving the screen, or changing owner or mailbox, ends any read still running.
  useEffect(
    () => () => {
      flight.current?.controller.abort();
      flight.current = null;
    },
    [scope],
  );

  const refresh = useCallback(() => {
    flight.current?.controller.abort();
    flight.current = null;
    load();
  }, [load]);

  const chooseScanWindow = useCallback(
    (days: ScanWindowDays) => {
      windowChoice.current = { scope, days };
      refresh();
    },
    [scope, refresh],
  );

  return { brief: state.brief, stage, completed: state.completed, refresh, chooseScanWindow };
}

/** Forget what the brief held for one owner (sign-out, disconnect). */
export function clearMailBriefMemory(userId: string): void {
  CacheService.getInstance().invalidatePattern(`${CACHE_PREFIX}${userId}_brief_`);
}
