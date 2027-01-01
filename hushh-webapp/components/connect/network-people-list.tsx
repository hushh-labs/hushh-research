"use client";

import { isNetworkOnline } from "@/lib/runtime/network-status";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useAuth } from "@/hooks/use-auth";
import { Input } from "@/components/ui/input";
import { Search, Users } from "@/components/icons";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Button } from "@hushh/morphy/ui/button";
import styles from "./connect-workspace.module.css";
import { NetworkPersonRow } from "@/components/connect/network-person-row";
import { PersonProfileService } from "@/lib/services/person-profile-service";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { ConnectionsServiceRequestError, type NetworkDegree, type NetworkPage } from "@/lib/services/connections-service";
import { openPersonProfilePreview } from "@/lib/connections/person-profile-preview";
import { connectPersonName } from "@/lib/connections/person-label";
import { subscribeToConnectionGraphChanges } from "@/lib/connections/connection-graph-events";
import { getAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { readConnectListMemory, saveConnectListMemory, connectListScrollTop, restoreConnectListScroll } from "@/lib/connect/connect-list-memory";
import { DIRECTORY_PASSIVE_REFRESH_AFTER_MS } from "@/lib/connect/directory-first-page-cache";
import { usePeriodicTask } from "@/lib/perf/use-periodic-task";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { cn } from "@/lib/utils";
import { NETWORK_FILTERS, NetworkPageCache, type NetworkListMode, type NetworkPageRead } from "@/lib/connect/network-page-cache";

type Snapshot = { query: string; degree?: NetworkDegree; page: number; scrollTop: number; focusRef?: string; focusControl?: "profile" | "mutual" | "request" | "connect" };
type ListProps = { mode: NetworkListMode; personRef?: string; visitKey: string; embedded?: boolean; retainedPages?: NetworkPageCache; onReady?: () => void; onDismiss?: () => void };

function cachedResult(cache: NetworkPageCache, read: NetworkPageRead, allowDiscoverySnapshot = false): NetworkPage | null {
  const pages: NetworkPage[] = [];
  for (let page = 1; page <= read.page; page++) {
    const value = (allowDiscoverySnapshot ? cache.peekDiscoverySnapshot({ ...read, page }) : undefined)
      ?? cache.peek({ ...read, page });
    if (!value) return null;
    pages.push(value);
    if (!value.hasMore) break;
  }
  const last = pages.at(-1);
  return last ? { ...last, items: pages.flatMap(page => page.items), suggestions: pages[0]?.suggestions } : null;
}

function markRequests(page: NetworkPage, requested: ReadonlySet<string>): NetworkPage {
  const mark = (person: NetworkPage["items"][number]) =>
    requested.has(person.publicPersonRef) && (!person.relationship || person.relationship === "none")
      ? { ...person, relationship: "pending_outgoing" as const }
      : person;
  const items = new Map<string, NetworkPage["items"][number]>();
  for (const person of page.items) {
    const previous = items.get(person.publicPersonRef);
    // A later public recommendation must not demote a qualified graph row.
    if (!previous?.networkDegree || person.networkDegree) items.set(person.publicPersonRef, mark(person));
  }
  return { ...page, items: [...items.values()], suggestions: page.suggestions?.map(mark) };
}

function NetworkEmptyState({ mode, degree, searching, onDismiss }: {
  mode: NetworkListMode;
  degree?: NetworkDegree;
  searching: boolean;
  onDismiss?: () => void;
}) {
  const extended = mode === "discovery" && degree === 3;
  const Icon = searching ? Search : Users;
  const [title, description] = searching
    ? ["No matching profiles", "Try a different name or check the spelling."]
    : mode === "mutuals"
      ? ["No mutual connections", "People you both know will appear here."]
      : extended
        ? ["No more people yet", "People further out in your network will show up here."]
        : degree === 2
          ? ["No one here yet", "Once your connections add others, they will show up here."]
          : ["No connections yet", mode === "connections"
            ? "Connections this person shares will appear here."
            : "People you connect with will appear here."];

  return (
    <Empty className="gap-3 px-3 py-6 sm:gap-3 sm:p-6 md:gap-3 md:p-6">
      <EmptyHeader>
        <EmptyMedia aria-hidden="true" className={styles.emptyCenteredBadge}>
          <Icon className="size-7" />
        </EmptyMedia>
        <EmptyTitle data-connect-role="section" className={styles.emptyCenteredTitle}>{title}</EmptyTitle>
        <EmptyDescription data-connect-role="description" className={styles.emptyCenteredSubtitle}>{description}</EmptyDescription>
      </EmptyHeader>
      {extended && !searching && onDismiss ? (
        <Button type="button" variant="muted" size="compact" data-connect-role="action"
          data-voice-control-id="network-find-people" className="min-h-11" onClick={onDismiss}>
          Back to Find people
        </Button>
      ) : null}
    </Empty>
  );
}

/** Shared list owner. Navigation history and snapshots contain no rows. */
export function NetworkPeopleList(props: ListProps) {
  const { userId } = useAuth();
  const generation = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, () => null);
  return <NetworkListSession key={`${userId ?? "signed-out"}:${generation}`} {...props} />;
}
function NetworkListSession({ mode, personRef, visitKey, embedded, retainedPages, onReady, onDismiss }: ListProps) {
  const { user, userId: owner } = useAuth();
  const generation = getAuthSessionGeneration();
  const memoryKey = `network:${visitKey}`;
  const [saved] = useState(() => readConnectListMemory<Snapshot>(owner, memoryKey));
  const [draftQuery, setDraftQuery] = useState(saved?.query ?? "");
  const query = useDebouncedValue(draftQuery.trim(), 250);
  const searchPending = draftQuery.trim() !== query;
  const [degree, setDegree] = useState<NetworkDegree | undefined>(saved?.degree);
  const extended = mode === "discovery" && degree === 3;
  const [page, setPage] = useState(saved?.page ?? 1);
  const [localPages] = useState(() => new NetworkPageCache());
  const pageCache = retainedPages ?? localPages;
  const [result, setResult] = useState<NetworkPage | null>(() => {
    const cached = user && cachedResult(pageCache, { mode, personRef, degree, query, page }, true);
    return cached ? markRequests(cached, new Set()) : null;
  });
  const [busy, setBusy] = useState(() => !(user && cachedResult(pageCache, { mode, personRef, degree, query, page })));
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [retry, setRetry] = useState(0);
  const [connecting, setConnecting] = useState<Set<string>>(() => new Set());
  const connectionIntents = useRef(new Set<string>());
  const requestedPeople = useRef(new Set<string>());
  const notifyingOwnRequest = useRef(false);
  const refreshKind = useRef<"quiet" | "invalidate" | null>(null);
  const lastForegroundRefresh = useRef(0);
  const [connectionErrors, setConnectionErrors] = useState<Record<string, string>>({});
  const root = useRef<HTMLElement>(null);
  const restore = useRef(Boolean(saved));
  const restoreSnapshot = useRef(saved);
  const requestRef = useRef(0);
  const lastSuccessfulRead = useRef<{ scope: string; page: number } | null>(null);
  const scope = JSON.stringify([owner, generation, mode, personRef, degree, query, revision]);
  const snapshot = useRef<Snapshot>({ query, degree, page, scrollTop: 0, focusRef: saved?.focusRef, focusControl: saved?.focusControl });
  snapshot.current = { ...snapshot.current, query: draftQuery, degree, page: restore.current && busy ? page : result?.page ?? page };
  useEffect(() => () => localPages.clear(), [localPages]);
  useLayoutEffect(() => {
    const scroll = root.current?.closest<HTMLElement>("[data-network-scroll-owner]");
    return () => {
      if (generation !== getAuthSessionGeneration()) return;
      saveConnectListMemory(owner, memoryKey, { ...snapshot.current, scrollTop: scroll?.scrollTop ?? connectListScrollTop() });
    };
  }, [generation, owner, memoryKey]);

  const refresh = useCallback((preserveRows = false) => {
    ++requestRef.current;
    const opener = root.current?.contains(document.activeElement) ? document.activeElement?.closest<HTMLElement>("[data-network-person]") : null;
    restoreSnapshot.current = { ...snapshot.current,
      scrollTop: root.current?.closest<HTMLElement>("[data-network-scroll-owner]")?.scrollTop ?? connectListScrollTop(),
      focusRef: opener?.dataset.networkPerson,
      focusControl: opener?.dataset.networkFocus === "mutual" ? "mutual" : opener?.dataset.networkFocus === "request" ? "request" : opener?.dataset.networkFocus === "connect" ? "connect" : "profile",
    };
    restore.current = true;
    requestedPeople.current.clear();
    refreshKind.current = preserveRows ? "quiet" : "invalidate";
    if (!preserveRows) {
      pageCache.clear();
      setResult(null);
    }
    setRevision(value => value + 1);
  }, [pageCache]);
  usePeriodicTask(`network-people-availability:${owner}:${visitKey}`, DIRECTORY_PASSIVE_REFRESH_AFTER_MS, () => {
    if (!busy && isNetworkOnline()) refresh(true);
  }, { enabled: Boolean(user && owner) });
  useEffect(() => subscribeToConnectionGraphChanges(event => {
    if (event.userId !== owner || notifyingOwnRequest.current) return;
    const reconcile = mode === "discovery" && event.reason === "reconcile";
    if (reconcile) pageCache.reconcile();
    refresh(reconcile);
  }), [owner, mode, pageCache, refresh]);
  useEffect(() => {
    const onFocus = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastForegroundRefresh.current < 200) return;
      const { degree, query, page } = snapshot.current;
      const read = { mode, personRef, degree, query: query.trim(), page };
      if (pageCache.peek(read) && pageCache.peek({ ...read, page: 1 })) return;
      lastForegroundRefresh.current = now;
      refresh(true);
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => { window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onFocus); };
  }, [mode, personRef, pageCache, refresh]);

  useEffect(() => {
    const controller = new AbortController();
    const request = ++requestRef.current;
    const previous = lastSuccessfulRead.current;
    const append = previous?.scope === scope && page === previous.page + 1;
    const read = { mode, personRef, degree, query, page };
    const refresh = refreshKind.current;
    refreshKind.current = null;
    const cached = user && !searchPending && !append && !refresh && cachedResult(pageCache, read);
    if (cached) {
      lastSuccessfulRead.current = { scope, page: cached.page };
      setResult(markRequests(cached, requestedPeople.current));
      setBusy(false);
      setError(null);
      return () => controller.abort();
    }
    const retained = user && !searchPending && !append && !refresh && cachedResult(pageCache, read, true);
    const keepRows = refresh === "quiet" || Boolean(retained);
    setBusy(true); setError(null);
    if (retained) setResult(markRequests(retained, requestedPeople.current));
    if (!append) {
      lastSuccessfulRead.current = null;
      if (!keepRows) setResult(null);
    }
    if (!user || searchPending) {
      if (!user) setBusy(false);
      return () => controller.abort();
    }
    void (async () => {
      try {
        const pages: NetworkPage[] = [];
        let token: Promise<string> | undefined;
        const getToken = () => token ??= user.getIdToken();
        for (let next = append ? page : 1; next <= page; next++) {
          if (controller.signal.aborted || generation !== getAuthSessionGeneration()) return;
          const value = await pageCache.load({ ...read, page: next }, getToken, Boolean(refresh) || retry > 0 && next === page);
          if (controller.signal.aborted || request !== requestRef.current || generation !== getAuthSessionGeneration()) return;
          if (mode === "discovery" && page === 1 && next === 1 && !query && revision === 0) {
            for (const filter of NETWORK_FILTERS) if (filter !== degree) void pageCache.load({ ...read, degree: filter }, getToken).catch(() => {});
          }
          pages.push(value);
          if (!keepRows && next === 1 && page > 1 && value.hasMore) {
            setResult(markRequests(value, requestedPeople.current));
          }
          if (!value.hasMore) break;
        }
        if (controller.signal.aborted || request !== requestRef.current || generation !== getAuthSessionGeneration()) return;
        const last = pages[pages.length - 1];
        if (last) {
          lastSuccessfulRead.current = { scope, page: last.page };
          const items = pages.flatMap(value => value.items);
          setResult(current => {
            const merged = append && current ? [...current.items, ...items] : items;
            return markRequests({
              ...last,
              items: merged,
              suggestions: append ? current?.suggestions : pages[0]?.suggestions,
            }, requestedPeople.current);
          });
        }
      } catch (failure) {
        if (controller.signal.aborted || request !== requestRef.current || generation !== getAuthSessionGeneration()) return;
        const status = failure instanceof ConnectionsServiceRequestError ? failure.status : null;
        const unavailable = status !== null && [401, 403, 404].includes(status);
        // Requalification failures can invalidate previously visible rows. Only a rate limit permits retaining them.
        if (!append || status !== 429) {
          lastSuccessfulRead.current = null;
          setResult(null);
        }
        if (unavailable) {
          pageCache.clear();
          saveConnectListMemory(owner, memoryKey, null);
        }
        setError(unavailable ? "This connection list is unavailable." : "Could not load connections. Please try again.");
      } finally {
        if (!controller.signal.aborted && request === requestRef.current && generation === getAuthSessionGeneration()) setBusy(false);
      }
    })();
    return () => controller.abort();
  }, [user, owner, generation, mode, personRef, degree, query, searchPending, page, revision, retry, memoryKey, scope, pageCache]);

  useEffect(() => { if (result && !busy && !error) onReady?.(); }, [result, busy, error, onReady]);

  useEffect(() => {
    const retained = restoreSnapshot.current;
    if (!result || busy || !restore.current || !retained) return;
    const scroll = root.current?.closest<HTMLElement>("[data-network-scroll-owner]");
    const frame = requestAnimationFrame(() => {
      restore.current = false;
      if (scroll) scroll.scrollTop = retained.scrollTop;
      const controls = Array.from(root.current?.querySelectorAll<HTMLButtonElement>("button[data-network-person]") ?? []).filter(element => element.dataset.networkPerson === retained.focusRef);
      const target = controls.find(element => (element.dataset.networkFocus ?? "profile") === (retained.focusControl ?? "profile"))
        ?? controls.find(element => !element.dataset.networkFocus);
      const fallback = root.current?.querySelector<HTMLInputElement>("input") ?? root.current;
      (target ?? fallback)?.focus({ preventScroll: true });
    });
    const cancel = !scroll ? restoreConnectListScroll(retained.scrollTop) : undefined;
    return () => { cancelAnimationFrame(frame); cancel?.(); };
  }, [result, busy]);

  const title = mode === "discovery" ? "Explore the network" : mode === "mutuals" ? `${result?.totalCount ?? ""} mutual ${result?.totalCount === 1 ? "connection" : "connections"}`.trim() : result?.person ? `${connectPersonName(result.person)}’s connections` : "Connections";
  const remember = (personRef: string, focusControl: "profile" | "mutual" | "request" | "connect" = "profile") => {
    const scrollTop = root.current?.closest<HTMLElement>("[data-network-scroll-owner]")?.scrollTop ?? connectListScrollTop();
    snapshot.current = { query: draftQuery, degree, page: result?.page ?? page, scrollTop, focusRef: personRef, focusControl };
    saveConnectListMemory(owner, memoryKey, snapshot.current);
  };
  // A refresh can replace rows while their explicit Connect actions are pending.
  // Keep intent/duplicate guards with the list owner, not a transient row.
  const connect = async (personRef: string) => {
    if (!user || !owner || connectionIntents.current.has(personRef)) return;
    connectionIntents.current.add(personRef);
    setConnecting(new Set(connectionIntents.current));
    setConnectionErrors(current => { const next = { ...current }; delete next[personRef]; return next; });
    remember(personRef, "connect");
    const active = () => Boolean(root.current?.isConnected) && generation === getAuthSessionGeneration();
    try {
      const token = await user.getIdToken();
      if (!active()) return;
      const relationship = await PersonProfileService.connect(personRef, token);
      // Committed writes still wake this owner after their source list closes.
      if (generation !== getAuthSessionGeneration()) return;
      const pending = active() && relationship?.status === "pending_outgoing";
      const connected = active() && relationship?.status === "connected";
      if (pending) {
        if (document.activeElement instanceof HTMLElement
          && document.activeElement.dataset.networkPerson === personRef
          && document.activeElement.dataset.networkFocus === "connect") {
          remember(personRef, "connect");
          restoreSnapshot.current = snapshot.current;
          restore.current = true;
        }
        requestedPeople.current.add(personRef);
        setResult(current => current ? markRequests(current, requestedPeople.current) : current);
      } else if (connected) refresh(true);
      notifyingOwnRequest.current = pending || connected;
      try { CacheSyncService.onConnectionGraphMutated(owner); }
      finally { notifyingOwnRequest.current = false; }
    } catch {
      if (active()) setConnectionErrors(current => ({ ...current, [personRef]: "Could not send request. Please try again." }));
    } finally {
      connectionIntents.current.delete(personRef);
      if (active()) setConnecting(new Set(connectionIntents.current));
    }
  };
  // Enforce the selected distance during staggered API rollouts and cache reads.
  const people = (result?.items ?? []).filter(person => !degree || person.networkDegree === degree);
  const showEmpty = result && !error && !searchPending && (!busy || result.page === page) && !people.length;
  const embeddedDiscovery = Boolean(embedded && mode === "discovery");
  const Heading = embedded ? "h3" : "h1";
  const controls = (
    <>
      {mode !== "mutuals" ? (
        <div className="relative">
          <Search aria-hidden="true" className="pointer-events-none absolute start-3.5 top-1/2 size-4 -translate-y-1/2 text-[color:var(--app-secondary-label)]" />
          <Input aria-label={extended ? "Search people by name" : "Search network by name"} placeholder="Search by name" value={draftQuery} className="h-10 rounded-full border-transparent bg-[color:var(--app-neutral-fill)] ps-10 text-[color:var(--app-label)] placeholder:text-[color:var(--app-secondary-label)] shadow-none focus-visible:border-transparent focus-visible:bg-[color:var(--app-neutral-fill)] focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]" maxLength={160}
            onChange={event => {
              const nextQuery = event.target.value;
              setDraftQuery(nextQuery);
              if (nextQuery.trim() === draftQuery.trim()) return;
              ++requestRef.current;
              restore.current = false;
              setResult(null);
              setBusy(true);
              setError(null);
              setPage(1);
            }} />
        </div>
      ) : null}
      {mode === "discovery" ? (
        <div className="flex items-center gap-3.5 border-b border-[color:var(--app-separator)] min-[360px]:gap-5" role="group" aria-label="Network filters">
          {NETWORK_FILTERS.map(value => (
            <button
              data-network-filter-tab=""
              key={value ?? "all"}
              type="button"
              aria-pressed={degree === value}
              className="relative shrink-0 whitespace-nowrap pb-2.5 pt-1.5 text-[13px] font-medium leading-snug text-[color:var(--app-secondary-label)] transition-colors hover:text-[color:var(--app-label)] focus-visible:rounded-[4px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)] aria-pressed:text-[color:var(--app-accent)] after:pointer-events-none after:absolute after:inset-x-0 after:-bottom-px after:h-[2px] after:rounded-full after:bg-transparent after:transition-colors after:content-[''] aria-pressed:after:bg-[color:var(--app-accent)] sm:text-[14px]"
              onClick={() => {
                if (value === degree) return;
                ++requestRef.current;
                restore.current = false;
                const scroller = root.current?.closest<HTMLElement>("[data-network-scroll-owner]");
                if (scroller) scroller.scrollTop = 0;
                const read = { mode, personRef, degree: value, query, page: 1 };
                const fresh = pageCache.peek(read);
                const cached = fresh ?? pageCache.peekDiscoverySnapshot(read);
                setResult(cached ? markRequests(cached, requestedPeople.current) : null);
                setBusy(!fresh);
                setError(null);
                setDegree(value);
                setPage(1);
              }}
            >
              {value === 1 ? "Connections" : value === 2 ? "Through" : value === 3 ? "Extended" : "All"}
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
  const body = (
    <>
      {busy && !result ? <p data-connect-role="description" role="status" className={cn("py-3 text-[12px] text-muted-foreground", embeddedDiscovery && "text-center")}>Loading connections</p> : null}
      {error ? <div role="alert" className="space-y-2 py-2"><p data-connect-role="description">{error}</p><button data-connect-role="action" type="button" className="min-h-11 rounded-full border border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)] px-4 text-[color:var(--app-label)] transition-colors hover:bg-[color:var(--app-neutral-fill)]" onClick={() => setRetry(value => value + 1)}>Try again</button></div> : null}
      {people.length ? <ul className="flex flex-col" aria-busy={busy} aria-label={extended ? "Extended network people" : undefined}>
        {people.map(person => <NetworkPersonRow key={person.publicPersonRef} person={person}
          connecting={connecting.has(person.publicPersonRef)} connectionError={connectionErrors[person.publicPersonRef]}
          onConnect={() => void connect(person.publicPersonRef)} onRemember={() => remember(person.publicPersonRef, "mutual")} onOpen={element => {
          remember(person.publicPersonRef, element.dataset.networkFocus === "request" ? "request" : "profile");
          openPersonProfilePreview({ personRef: person.publicPersonRef, presentation: "connect" }, element);
        }} />)}
      </ul> : null}
      {showEmpty ? (
        <NetworkEmptyState mode={mode} degree={degree} searching={Boolean(query)} onDismiss={onDismiss} />
      ) : null}
      {result && !result.hasMore && result.totalCount !== undefined && result.items.length < result.totalCount ? <p data-connect-role="description" className="pt-2 text-[12px] text-muted-foreground">Some mutual connections are unavailable to view.</p> : null}
      {extended && result && people.length > 0 && !result.hasMore && !error ? <p data-connect-role="description" role="status" className="pt-2 text-[12px] text-muted-foreground">You’ve reached the end of this list.</p> : null}
      {result?.hasMore && !error ? <div className="pt-3"><button data-connect-role="action" type="button" className="min-h-11 rounded-full border border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)] px-5 text-[color:var(--app-label)] transition-colors hover:bg-[color:var(--app-neutral-fill)]" disabled={busy} onClick={() => setPage(result.page + 1)}>{mode === "mutuals" ? "Load more mutual connections" : extended ? "Load more people" : "Load more connections"}</button></div> : null}
    </>
  );
  return <section ref={root} tabIndex={-1} className={cn(styles.network, "mx-auto w-full min-w-0 max-w-[880px]", embeddedDiscovery ? "flex min-h-full flex-col" : "space-y-3", !embeddedDiscovery && embedded && showEmpty && "flex min-h-full flex-col", !embedded && "px-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] sm:px-5")} data-testid={mode === "mutuals" ? "mutual-connections-list" : "network-people-list"}>
    {!embeddedDiscovery ? (
      <header className="min-w-0 space-y-0.5 [overflow-wrap:anywhere]">
        <Heading data-connect-role="section">{title}</Heading>
        <p data-connect-role="description" className="max-w-prose text-sm leading-snug text-muted-foreground">{mode === "mutuals" ? `People connected to both you${result?.person ? ` and ${connectPersonName(result.person)}` : " and this person"}.` : mode === "connections" ? "Eligible people connected to your direct connection." : extended ? "People across your extended network." : "Connected through your network."}</p>
        {mode === "mutuals" && result?.hasMore && result.totalCount !== undefined ? <p data-connect-role="description" className="text-sm text-muted-foreground">Showing {result.items.length} of {result.totalCount}</p> : null}
      </header>
    ) : null}
    {embeddedDiscovery ? (
      <>
        <div className="sticky top-0 z-10 shrink-0 space-y-3 bg-[color:var(--app-card-surface-default-solid)] pt-0.5">
          {controls}
        </div>
        <div className={cn("min-w-0 flex-1 pt-1", (showEmpty || (busy && !result)) && "flex flex-col justify-center")}>
          {body}
        </div>
      </>
    ) : (
      <>
        {controls}
        {body}
      </>
    )}
  </section>;
}
