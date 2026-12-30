"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import {
  displayMailBrief,
  restoreMailBrief,
  type DisplayMailBrief,
  fetchMailBrief,
  fetchMailCompleted,
  type BriefStage,
  type MailBrief,
  type MailCompleted,
  type SharedMailHistoryDays,
} from "@/lib/mail/mail-brief-client";
import {
  snapshotMailRevision,
  subscribeMailRevision,
  MAIL_OVERVIEW_CACHE_PREFIX,
  useVaultUnlockGeneration,
} from "@/lib/mail/mail-cache-lifecycle";
import {
  MailOverviewError,
  type MailOverviewReason,
} from "@/lib/mail/mail-overview-client";
import { CacheService } from "@/lib/services/cache-service";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

const CACHE_PREFIX = MAIL_OVERVIEW_CACHE_PREFIX;
const CACHE_TTL_MS = 10 * 60_000;
/** A returning tab revalidates after this long, so the brief is never silently old. */
const REVALIDATE_AFTER_MS = 60_000;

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

type Cached = { brief: DisplayMailBrief | null; briefAt: number; completedAt: number };

export type MailBriefState = {
  brief: BriefPart<MailBrief>;
  /** The step the hub is on while the brief is being built; `null` once it is answered or when nothing is loading. */
  stage: BriefStage | null;
  completed: BriefPart<MailCompleted>;
  refresh: () => void;
  live?: boolean;
  changeHistory?: (days: SharedMailHistoryDays) => void;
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
  const unlockGen = useVaultUnlockGeneration();
  // Display scope tracks unlock generation so silent token renewal preserves painted data.
  const scope = JSON.stringify([userId, accountKey, expectedAccount, ready, unlockGen]);
  const key = ready && userId && accountKey ? cacheKey(userId, accountKey) : null;
  const cachedNow = useCallback(() => {
    const data = key ? CacheService.getInstance().peek<Cached>(key)?.data : null;
    if (!data || (expectedAccount && data.brief && data.brief.account !== expectedAccount)) return null;
    return data;
  }, [key, expectedAccount]);
  function initialState() {
    const data = cachedNow();
    return {
      scope,
      brief: data?.brief
        ? { ...EMPTY, status: "ready" as const, data: restoreMailBrief(data.brief), fetchedAt: data.briefAt } : EMPTY,
      completed: { ...EMPTY, fetchedAt: data?.completedAt ?? 0 },
      liveEpoch: null as number | null,
    };
  }
  const [state, setState] = useState<{
    scope: string;
    brief: BriefPart<MailBrief>;
    completed: BriefPart<MailCompleted>;
    liveEpoch: number | null;
  }>(initialState);
  if (state.scope !== scope) setState(initialState());
  const [stage, setStage] = useState<BriefStage | null>(null);
  const flight = useRef<{ scope: string; controller: AbortController } | null>(null);
  const latestScope = useRef(scope);
  latestScope.current = scope;

  useEffect(() => {
    if (!key) return;
    const cache = CacheService.getInstance();
    const restore = () => {
      const data = cachedNow();
      if (!data || latestScope.current !== scope) return;
      const refreshing = flight.current?.scope === scope;
      setState(prev => {
        if (prev.scope !== scope || prev.liveEpoch !== null) return prev;
        return {
          ...prev,
          brief: !prev.brief.data && data.brief
            ? { ...EMPTY, status: "ready", data: restoreMailBrief(data.brief), fetchedAt: data.briefAt, refreshing } : prev.brief,
        };
      });
    };
    const stop = cache.subscribe(event => {
      if (event.type === "set" && event.key === key && cache.peek(key)?.isStale) restore();
    });
    const purge = subscribeMailRevision(() => {
      flight.current?.controller.abort();
      flight.current = null;
      setStage(null);
      setState({ scope, brief: EMPTY, completed: EMPTY, liveEpoch: null });
    });
    restore();
    return () => { stop(); purge(); };
  }, [key, scope, cachedNow]);

  const load = useCallback((historyDays?: SharedMailHistoryDays, verifiedAccount?: string) => {
    if (!ready || flight.current?.scope === scope) return;
    flight.current?.controller.abort();
    const controller = new AbortController();
    flight.current = { scope, controller };
    const requestEpoch = snapshotVaultSessionEpoch();
    const revision = snapshotMailRevision();
    const token = vaultOwnerToken as string;
    const auth = { vaultOwnerToken: token, expectedAccount: expectedAccount ?? verifiedAccount ?? null, signal: controller.signal };
    const current = () => latestScope.current === scope && revision === snapshotMailRevision() && isVaultSessionEpochCurrent(requestEpoch) && !controller.signal.aborted;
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
          const cacheable = cachedNow();
          if (userId && accountKey) {
            CacheService.getInstance().set<Cached>(
              cacheKey(userId, accountKey),
              {
                brief: pick === "brief" ? displayMailBrief(data as unknown as MailBrief)
                  : cacheable?.brief ? displayMailBrief(cacheable.brief) : null,
                briefAt: pick === "brief" ? fetchedAt : (cacheable?.briefAt ?? 0),
                completedAt: pick === "completed" ? fetchedAt : (cacheable?.completedAt ?? 0),
              },
              CACHE_TTL_MS,
            );
          }
          setState((value) => ({
            ...value,
            [pick]: { status: "ready", data, error: null, refreshing: false, fetchedAt },
            ...(pick === "brief" ? { liveEpoch: requestEpoch } : {}),
          }));
        })
        .catch((raw: unknown) => {
        if (!current()) return;
        const error = failure(raw);
        if (error.reason === "aborted") return;
        const loss = ACCESS_LOSS.has(error.reason);
        if (loss) {
          controller.abort();
          if (key && (error.reason === "reconnect_required" || error.reason === "account_changed" || error.reason === "connect_required")) {
            CacheService.getInstance().invalidate(key);
          }
          const denied = { ...EMPTY, status: "error" as const, error };
          setState({ scope, brief: denied, completed: denied, liveEpoch: null });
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
      settle("brief", fetchMailBrief({ ...auth, ...(historyDays !== undefined && {historyDays}), onStage: (step) => { if (current()) setStage(step); } })),
      settle("completed", fetchMailCompleted(auth)),
    ]).finally(() => {
      if (flight.current?.controller === controller) {
        flight.current = null;
        setStage(null);
      }
    });
  }, [ready, scope, vaultOwnerToken, expectedAccount, userId, accountKey, cachedNow, key]);

  useEffect(() => () => {
    flight.current?.controller.abort();
    flight.current = null;
  }, [scope, epoch, vaultOwnerToken]);

  useEffect(() => {
    if (!ready || !active) return;
    const newest = Math.min(state.brief.fetchedAt, state.completed.fetchedAt);
    if (state.liveEpoch !== epoch || !newest || Date.now() - newest > REVALIDATE_AFTER_MS) load();
    // A completed response must not trigger another read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, active, scope, epoch, load]);

  const refresh = useCallback(() => {
    flight.current?.controller.abort();
    flight.current = null;
    load();
  }, [load]);

  // Actions remain disabled until a live read confirms the account (old copies paint, never act).
  const verifiedAccount =
    state.scope === scope && state.liveEpoch === epoch
      ? (expectedAccount ?? state.brief.data?.account)
      : undefined;
  const changeHistory = useCallback((days: SharedMailHistoryDays) => {
    if (!ready || !verifiedAccount || latestScope.current !== scope || !isVaultSessionEpochCurrent(epoch)) return;
    flight.current?.controller.abort();
    flight.current = null;
    load(days, verifiedAccount);
  }, [ready, verifiedAccount, scope, epoch, load]);

  return { brief: state.brief, stage, completed: state.completed, refresh, live: Boolean(verifiedAccount),
    changeHistory: ready && verifiedAccount ? changeHistory : undefined };
}

/** Forget what the brief held for one owner (sign-out, disconnect). */
export function clearMailBriefMemory(userId: string): void {
  CacheService.getInstance().invalidatePattern(`${CACHE_PREFIX}${userId}_brief_`);
}
