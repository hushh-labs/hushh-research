"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useSyncExternalStore } from "react";

import {
  fetchRecentMail,
  MAIL_OVERVIEW_INITIAL_ROWS,
  MAIL_OVERVIEW_ROW_CAP,
  MailOverviewError,
  openMailMessage,
  prepareMailReply,
  searchMail,
  type MailOverviewPage,
  type MailOverviewReason,
  type MailOverviewRow,
  type MailReplySource,
  type OpenedOverviewMessage,
} from "@/lib/mail/mail-overview-client";
import {
  subscribeMailRevision,
  MAIL_OVERVIEW_CACHE_PREFIX,
  purgeOwnerMailCopies,
  useVaultUnlockGeneration,
} from "@/lib/mail/mail-cache-lifecycle";
import { CacheService } from "@/lib/services/cache-service";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

const CACHE_PREFIX = MAIL_OVERVIEW_CACHE_PREFIX;
const CACHE_TTL_MS = 10 * 60_000;
/** A returning tab revalidates after this long, so the list is never silently old. */
const REVALIDATE_AFTER_MS = 60_000;

/** Forgets every remembered Mail copy for one owner. */
export function clearMailOverviewMemory(userId: string): void {
  purgeOwnerMailCopies(userId);
}

/**
 * Failures that mean this account's mail cannot be shown right now. Their rows
 * are dropped: an expired grant, a different account or a withdrawn read must
 * not leave the old mail on screen. An ordinary refresh failure keeps them.
 */
const ACCESS_LOSS: ReadonlySet<MailOverviewReason> = new Set([
  "auth_missing",
  "connect_required",
  "reconnect_required",
  "account_changed",
  "unavailable",
  "private_runtime",
]);

type Section = {
  page: MailOverviewPage | null;
  loading: boolean;
  /** A page is on screen and a newer one is being read. */
  refreshing: boolean;
  error: MailOverviewError | null;
  fetchedAt: number;
};

export type MailOpenedState = {
  sourceId: string;
  status: "loading" | "ready" | "error";
  message: OpenedOverviewMessage | null;
  error: MailOverviewError | null;
};

type State = {
  scopeKey: string;
  recent: Section & { expanded: boolean };
  search: (Section & { query: string }) | null;
  opened: MailOpenedState | null;
};

type Action =
  | { type: "reset"; state: State }
  | { type: "recent_hydrated"; cached: CachedRecent; refreshing: boolean }
  | { type: "recent_start"; expanded?: boolean }
  /** `fetchedAt` is when the read finished, taken once: the screen and the cache agree. */
  | { type: "recent_done"; page: MailOverviewPage; fetchedAt: number }
  | { type: "recent_failed"; error: MailOverviewError }
  | { type: "search_start"; query: string }
  | { type: "search_done"; page: MailOverviewPage }
  | { type: "search_failed"; error: MailOverviewError }
  | { type: "search_clear" }
  | { type: "open_start"; sourceId: string }
  | { type: "open_done"; message: OpenedOverviewMessage }
  | { type: "open_failed"; error: MailOverviewError }
  | { type: "open_close" };

const EMPTY_SECTION: Section = {
  page: null,
  loading: false,
  refreshing: false,
  error: null,
  fetchedAt: 0,
};

function freshState(scopeKey: string, cached: CachedRecent | null): State {
  return {
    scopeKey,
    recent: {
      ...EMPTY_SECTION,
      page: cached?.page ?? null,
      fetchedAt: cached?.fetchedAt ?? 0,
      expanded: false,
    },
    search: null,
    opened: null,
  };
}

function reduce(state: State, action: Action): State {
  switch (action.type) {
    case "reset":
      return action.state;
    case "recent_hydrated":
      if (state.recent.page) return state;
      return {
        ...state,
        recent: {
          ...state.recent,
          page: action.cached.page,
          fetchedAt: action.cached.fetchedAt,
          loading: false,
          refreshing: action.refreshing,
          error: null,
        },
      };
    case "recent_start":
      return {
        ...state,
        recent: {
          ...state.recent,
          expanded: action.expanded ?? state.recent.expanded,
          loading: !state.recent.page,
          refreshing: Boolean(state.recent.page),
          error: null,
        },
      };
    case "recent_done":
      return {
        ...state,
        recent: {
          ...state.recent,
          page: action.page,
          loading: false,
          refreshing: false,
          error: null,
          // Only a read that succeeded for this account moves it. A failed or
          // superseded read leaves the time of the rows still on screen.
          fetchedAt: action.fetchedAt,
        },
      };
    case "recent_failed":
      return {
        ...state,
        recent: {
          ...state.recent,
          // Same account, ordinary failure: keep what was shown and say so.
          page: ACCESS_LOSS.has(action.error.reason) ? null : state.recent.page,
          loading: false,
          refreshing: false,
          error: action.error,
        },
        // Access is gone for everything, including a search and an open message.
        search: ACCESS_LOSS.has(action.error.reason) ? null : state.search,
        opened: ACCESS_LOSS.has(action.error.reason) ? null : state.opened,
      };
    case "search_start":
      return {
        ...state,
        search: { ...EMPTY_SECTION, query: action.query, loading: true },
        opened: null,
      };
    case "search_done":
      return state.search
        ? {
            ...state,
            search: {
              ...state.search,
              page: action.page,
              loading: false,
              error: null,
              fetchedAt: Date.now(),
            },
          }
        : state;
    case "search_failed":
      return state.search
        ? {
            ...state,
            search: {
              ...state.search,
              // A different query's rows are never shown under this one.
              page: null,
              loading: false,
              error: action.error,
            },
          }
        : state;
    case "search_clear":
      return { ...state, search: null, opened: null };
    case "open_start":
      return {
        ...state,
        opened: {
          sourceId: action.sourceId,
          status: "loading",
          message: null,
          error: null,
        },
      };
    case "open_done":
      return state.opened
        ? {
            ...state,
            opened: { ...state.opened, status: "ready", message: action.message },
          }
        : state;
    case "open_failed":
      return state.opened
        ? {
            ...state,
            opened: { ...state.opened, status: "error", error: action.error },
          }
        : state;
    case "open_close":
      return { ...state, opened: null };
  }
}

type CachedRecent = { page: MailOverviewPage; fetchedAt: number };
type SavedRecent = {
  page: {
    account: string;
    scope: MailOverviewPage["scope"];
    items: Pick<MailOverviewRow, "subject" | "sender" | "receivedAt" | "unread">[];
  };
  fetchedAt: number;
};

function displayRecent(page: SavedRecent["page"]) {
  return {
    account: page.account, scope: page.scope,
    items: page.items.slice(0, MAIL_OVERVIEW_INITIAL_ROWS).map(({ subject, sender, receivedAt, unread }) => ({
      subject, sender, receivedAt, unread,
    })),
  };
}

function asError(error: unknown): MailOverviewError {
  return error instanceof MailOverviewError
    ? error
    : new MailOverviewError("unknown", { cause: error });
}

export type UseMailOverviewInput = {
  userId: string | null;
  /** Scopes cached rows. The account's Google subject, or its address when there is none. */
  accountKey: string | null;
  /** The Google subject the server must answer from, when the status reports one. */
  expectedAccount: string | null;
  vaultOwnerToken: string | null;
  connected: boolean;
  /** Only the visible Overview reads mail; a retained inactive pane never does. */
  active: boolean;
};

export function useMailOverview({
  userId,
  accountKey,
  expectedAccount,
  vaultOwnerToken,
  connected,
  active,
}: UseMailOverviewInput) {
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, snapshotVaultSessionEpoch);
  const unlockGen = useVaultUnlockGeneration();
  const ready = Boolean(connected && userId && accountKey && vaultOwnerToken);
  const scopeKey = JSON.stringify([userId, accountKey, expectedAccount, unlockGen, ready]);
  // Display cache keys on owner + account only (never session epoch, never search text or opened email).
  const cacheKey = `${CACHE_PREFIX}${userId ?? "guest"}_${accountKey ?? "none"}`;

  const cached = useCallback(
    () => {
      const data = CacheService.getInstance().peek<SavedRecent>(cacheKey)?.data;
      if (!data?.page || (expectedAccount && data.page.account !== expectedAccount)) return null;
      const page = displayRecent(data.page);
      return {
        fetchedAt: data.fetchedAt,
        page: {
          ...page,
          items: page.items.map((row, index) => ({ ...row, preview: null, sourceId: `copy:${index}` })),
          coverage: { requested: MAIL_OVERVIEW_INITIAL_ROWS, returned: page.items.length, moreAvailable: false, cap: MAIL_OVERVIEW_ROW_CAP },
        },
      };
    },
    [cacheKey, expectedAccount],
  );
  const [stored, dispatch] = useReducer(reduce, undefined, () =>
    freshState(scopeKey, ready ? cached() : null),
  );
  // A scope switch must not render the previous account's rows for even one frame.
  const state = useMemo(
    () => (stored.scopeKey === scopeKey ? stored : freshState(scopeKey, ready ? cached() : null)),
    [stored, scopeKey, ready, cached],
  );

  // Everything an in-flight request needs to know whether it is still wanted.
  const live = useRef({ scopeKey, token: vaultOwnerToken, expectedAccount });
  const generation = useRef(0);
  const tickets = useRef({ recent: 0, search: 0, open: 0 });
  const controllers = useRef<Record<"recent" | "search" | "open", AbortController | null>>({
    recent: null,
    search: null,
    open: null,
  });
  const stateRef = useRef(state);
  useLayoutEffect(() => {
    live.current = { scopeKey, token: vaultOwnerToken, expectedAccount };
    stateRef.current = state;
  }, [state, scopeKey, vaultOwnerToken, expectedAccount]);

  const abortAll = useCallback(() => {
    for (const key of ["recent", "search", "open"] as const) {
      controllers.current[key]?.abort();
      controllers.current[key] = null;
    }
  }, []);

  useEffect(() => {
    generation.current += 1;
    dispatch({ type: "reset", state: freshState(scopeKey, ready ? cached() : null) });
    const stop = subscribeMailRevision(() => {
      generation.current += 1;
      abortAll();
      dispatch({ type: "reset", state: freshState(scopeKey, null) });
    });
    return () => { stop(); abortAll(); };
  }, [scopeKey, ready, cached, abortAll]);

  useEffect(() => {
    if (!ready) return;
    return CacheService.getInstance().subscribe((event) => {
      if (event.type !== "set" || event.key !== cacheKey || live.current.scopeKey !== scopeKey) return;
      const copy = cached();
      if (copy && !stateRef.current.recent.page) {
        dispatch({ type: "recent_hydrated", cached: copy, refreshing: Boolean(controllers.current.recent) });
      }
    });
  }, [cacheKey, cached, ready, scopeKey]);

  const begin = useCallback((kind: "recent" | "search" | "open") => {
    controllers.current[kind]?.abort();
    const controller = new AbortController();
    controllers.current[kind] = controller;
    const ticket = ++tickets.current[kind];
    const mine = generation.current;
    const requestEpoch = snapshotVaultSessionEpoch();
    const isCurrent = () =>
      mine === generation.current &&
      ticket === tickets.current[kind] &&
      isVaultSessionEpochCurrent(requestEpoch) &&
      !controller.signal.aborted;
    return { signal: controller.signal, isCurrent };
  }, []);

  /** A page for another Google account than the one shown is never applied. */
  const accountMatches = useCallback(
    (account: string) =>
      !live.current.expectedAccount || account === live.current.expectedAccount,
    [],
  );

  const request = useCallback(
    () => ({
      vaultOwnerToken: live.current.token ?? "",
      expectedAccount: live.current.expectedAccount,
    }),
    [],
  );

  const loadRecent = useCallback(
    async (options: { expanded?: boolean } = {}) => {
      if (!ready) return;
      const expanded = options.expanded ?? stateRef.current.recent.expanded;
      const { signal, isCurrent } = begin("recent");
      dispatch({ type: "recent_start", expanded });
      try {
        const page = await fetchRecentMail({
          ...request(),
          signal,
          limit: expanded ? MAIL_OVERVIEW_ROW_CAP : MAIL_OVERVIEW_INITIAL_ROWS,
        });
        if (!isCurrent()) return;
        if (!accountMatches(page.account)) {
          CacheService.getInstance().invalidate(cacheKey);
          dispatch({
            type: "recent_failed",
            error: new MailOverviewError("account_changed"),
          });
          return;
        }
        const fetchedAt = Date.now();
        CacheService.getInstance().set<SavedRecent>(
          cacheKey,
          { page: displayRecent(page), fetchedAt },
          CACHE_TTL_MS,
        );
        dispatch({ type: "recent_done", page, fetchedAt });
      } catch (error) {
        const failure = asError(error);
        if (failure.reason === "aborted" || !isCurrent()) return;
        if (failure.reason === "connect_required" || failure.reason === "reconnect_required" || failure.reason === "account_changed") {
          CacheService.getInstance().invalidate(cacheKey);
        }
        dispatch({ type: "recent_failed", error: failure });
      }
    },
    [accountMatches, begin, cacheKey, ready, request],
  );

  // Recent mail loads when the Overview is showing, independently of any
  // receipt scan, and revalidates what a cache painted. Search queries and
  // open messages are never persisted in CacheService.
  useEffect(() => {
    if (!ready || !active) return;
    void loadRecent();
  }, [active, loadRecent, ready, scopeKey, epoch, vaultOwnerToken]);

  // A tab returning to the foreground never shows a list that has quietly aged.
  useEffect(() => {
    if (!ready || !active || typeof document === "undefined") return;
    const onVisible = () => {
      const current = stateRef.current;
      const snap = CacheService.getInstance().peek<SavedRecent>(cacheKey);
      if (
        document.visibilityState === "visible" &&
        !current.search &&
        !current.opened &&
        !current.recent.loading &&
        !current.recent.refreshing &&
        ((snap && !snap.isFresh) || Date.now() - current.recent.fetchedAt > REVALIDATE_AFTER_MS)
      ) {
        void loadRecent();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [active, cacheKey, loadRecent, ready]);

  const submitSearch = useCallback(
    async (rawQuery: string) => {
      const query = rawQuery.trim();
      if (!ready || !query) return;
      const { signal, isCurrent } = begin("search");
      dispatch({ type: "search_start", query });
      try {
        const page = await searchMail({ ...request(), signal, query });
        if (!isCurrent()) return;
        if (!accountMatches(page.account)) {
          dispatch({ type: "search_failed", error: new MailOverviewError("account_changed") });
          return;
        }
        dispatch({ type: "search_done", page });
      } catch (error) {
        const failure = asError(error);
        if (failure.reason === "aborted" || !isCurrent()) return;
        dispatch({ type: "search_failed", error: failure });
      }
    },
    [accountMatches, begin, ready, request],
  );

  const clearSearch = useCallback(() => {
    controllers.current.search?.abort();
    controllers.current.open?.abort();
    tickets.current.search += 1;
    tickets.current.open += 1;
    dispatch({ type: "search_clear" });
  }, []);

  const openRow = useCallback(
    async (row: Pick<MailOverviewRow, "sourceId">) => {
      if (!ready || row.sourceId.startsWith("copy:")) return;
      const { signal, isCurrent } = begin("open");
      dispatch({ type: "open_start", sourceId: row.sourceId });
      try {
        const { account, message } = await openMailMessage({
          ...request(),
          signal,
          sourceId: row.sourceId,
        });
        if (!isCurrent()) return;
        if (!accountMatches(account) || message.sourceId !== row.sourceId) {
          dispatch({ type: "open_failed", error: new MailOverviewError("account_changed") });
          return;
        }
        dispatch({ type: "open_done", message });
      } catch (error) {
        const failure = asError(error);
        if (failure.reason === "aborted" || !isCurrent()) return;
        dispatch({ type: "open_failed", error: failure });
      }
    },
    [accountMatches, begin, ready, request],
  );

  const closeOpened = useCallback(() => {
    controllers.current.open?.abort();
    tickets.current.open += 1;
    dispatch({ type: "open_close" });
  }, []);

  /** A fresh reply reference for the message on screen. Throws a typed error. */
  const replySource = useCallback(
    async (sourceId: string): Promise<MailReplySource> => {
      if (!ready || sourceId.startsWith("copy:")) throw new MailOverviewError("auth_missing");
      const mine = generation.current;
      const requestEpoch = snapshotVaultSessionEpoch();
      const { account, reply } = await prepareMailReply({ ...request(), sourceId });
      // The answer belongs to this scope or it is dropped: never a reply from
      // another account, and never one prepared after the screen moved on.
      if (mine !== generation.current || !isVaultSessionEpochCurrent(requestEpoch) || !accountMatches(account)) {
        throw new MailOverviewError("account_changed");
      }
      return reply;
    },
    [accountMatches, ready, request],
  );

  return {
    ready,
    recent: state.recent,
    search: state.search,
    opened: state.opened,
    viewMore: useCallback(() => loadRecent({ expanded: true }), [loadRecent]),
    refresh: useCallback(
      () => (stateRef.current.search ? submitSearch(stateRef.current.search.query) : loadRecent()),
      [loadRecent, submitSearch],
    ),
    retryOpen: useCallback(() => {
      const opened = stateRef.current.opened;
      const page = stateRef.current.search?.page ?? stateRef.current.recent.page;
      const row = page?.items.find((item) => item.sourceId === opened?.sourceId);
      if (row) void openRow(row);
    }, [openRow]),
    submitSearch,
    clearSearch,
    openRow,
    closeOpened,
    replySource,
  };
}
