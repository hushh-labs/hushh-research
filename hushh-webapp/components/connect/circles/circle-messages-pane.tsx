"use client";

import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { CircleChatSession } from "@/lib/services/circle-chat-service";
import Link from "next/link";
import Image from "next/image";
import { useAuth } from "@/hooks/use-auth";
import { VaultContext } from "@/lib/vault/vault-context";
import { OneLocationService } from "@/lib/one-location/service";
import { subscribeToOneLocationStateChanges } from "@/lib/one-location/one-location-state-events";
import { CIRCLE_CHAT_CHANGED } from "@/lib/circle-chat/events";
import type { OneLocationCircleSummary } from "@/lib/one-location/types";
import { ROUTES } from "@/lib/navigation/routes";
import { CONNECT_CIRCLES_LIST_HREF, CONNECT_CIRCLE_ACTION_PARAM, CONNECT_CIRCLE_ID_PARAM } from "@/lib/navigation/connect-routes";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { writeLastMessagesSelection } from "@/lib/direct-messages/last-selection";
import { CircleChat } from "./circle-chat";
import { MessagesCircleManagement } from "@/components/direct-messages/messages-circle-management";
import { AgentDockPortal } from "@/components/agent/agent-dock";
import { MessagesBackButton } from "@/components/direct-messages/messages-back-button";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import { Button } from "@/components/ui/button";
import { ArrowLeft, Lock, Plus, RefreshCw, Search, UsersRound, X } from "@/components/icons";
import { EmptyState } from "@/lib/morphy-ux/ui/surface-primitives";
import styles from "./circle-messages-pane.module.css";
import peopleStyles from "@/components/direct-messages/direct-messages-page.module.css";
import quietStyles from "@/components/direct-messages/messages-quiet-action.module.css";

function GroupAvatar({ photoUrl, header = false }: { photoUrl?: string | null; header?: boolean }) {
  return <span className={`${styles.groupAvatar} ${header ? styles.headerAvatar : ""}`} aria-hidden="true">
    <span className={styles.groupAvatarFront}>{photoUrl ? <Image src={photoUrl} alt="" width={33} height={33} unoptimized /> : <UsersRound className="size-5" />}</span>
  </span>;
}

/** The Chat lane reuses the same Circle membership and encrypted thread as Connect. */
export function CircleMessagesPane({ active = true, initialCircleId = null, onThreadOpenChange, onCircleCountChange, laneSwitcher, headerActions, profileAction, theme = "light" }: {
  active?: boolean;
  initialCircleId?: string | null;
  onThreadOpenChange?: (open: boolean) => void;
  onCircleCountChange?: (count: number | null) => void;
  laneSwitcher?: ReactNode;
  headerActions?: ReactNode;
  profileAction?: ReactNode;
  theme?: "light" | "dark";
}) {
  const { user, userId } = useAuth();
  const vault = useContext(VaultContext);
  const token = vault?.vaultOwnerToken ?? null;
  const ownerId = userId;
  const vaultKey = vault?.vaultKey ?? null;
  const directoryScope = useMemo(() => ({ ownerId, token, vaultKey }), [ownerId, token, vaultKey]);
  const [loaded, setLoaded] = useState<{ scope: typeof directoryScope; circles: OneLocationCircleSummary[] } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(initialCircleId);
  const [loadingScope, setLoadingScope] = useState<typeof directoryScope | null>(null);
  const [errorScope, setErrorScope] = useState<typeof directoryScope | null>(null);
  const loading = loadingScope === directoryScope;
  const error = errorScope === directoryScope;
  const [search, setSearch] = useState("");
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [chatHeaderActionsHost, setChatHeaderActionsHost] = useState<HTMLDivElement | null>(null);
  const [management, setManagement] = useState<{ scope: typeof directoryScope; circleId: string | null } | null>(null);
  const managementRef = useRef(management); managementRef.current = management;
  const paneActiveRef = useRef(active); paneActiveRef.current = active;
  const directoryScopeRef = useRef(directoryScope); directoryScopeRef.current = directoryScope;
  const refreshDirectory = useRef<((isCurrent?: () => boolean) => Promise<OneLocationCircleSummary[] | null>) | null>(null);
  const managementScope = useMemo(() => ownerId && token && vaultKey ? { ownerId, token, vaultKey } : null, [ownerId, token, vaultKey]);
  const openManagement = (circleId: string | null = null) => {
    if (active && managementScope) setManagement({ scope: directoryScope, circleId });
  };

  const joinCircleHref = `${CONNECT_CIRCLES_LIST_HREF}&${CONNECT_CIRCLE_ACTION_PARAM}=join-circle`;
  const circleDetailHref = (circleId: string) =>
    `${CONNECT_CIRCLES_LIST_HREF}&${CONNECT_CIRCLE_ACTION_PARAM}=circle-detail&${CONNECT_CIRCLE_ID_PARAM}=${encodeURIComponent(circleId)}`;

  const closeThread = () => {
    setSelectedId(null);
    writeLastMessagesSelection(ownerId, { lane: "circles", circleId: null });
  };

  useEffect(() => {
    if (initialCircleId) setSelectedId(initialCircleId);
  }, [initialCircleId]);

  useEffect(() => {
    if (!active) { setSelectedId(null); setManagement(null); }
  }, [active]);
  useEffect(() => subscribeAuthSessionGeneration(() => setManagement(null)), []);

  useBackLayer(ROUTES.ONE_MESSAGES, active && selectedId ? 1 : 0, () => {
    closeThread();
    return true;
  });

  useEffect(() => {
    const { token, ownerId, vaultKey } = directoryScope;
    if (!token || !ownerId || !vaultKey) return;
    let active = true;
    let requestVersion = 0;
    const refresh = async (isCurrent: () => boolean = () => true) => {
      if (!isCurrent()) return null;
      const version = ++requestVersion;
      setLoadingScope(directoryScope);
      try {
        // The directory also contains Trusted/SMS circles. Their private
        // roster contracts exclude group chat, even with active membership.
        const circles = (await OneLocationService.listCircles(token)).filter(
          (circle) => !circle.isSystem && !circle.systemKind,
        );
        if (!active || version !== requestVersion || !isCurrent()) return null;
        setLoaded({ scope: directoryScope, circles });
        setErrorScope(null);
        return circles;
      } catch {
        if (active && version === requestVersion && isCurrent()) setErrorScope(directoryScope);
        return null;
      } finally {
        if (active && version === requestVersion) setLoadingScope(current => current === directoryScope ? null : current);
      }
    };
    refreshDirectory.current = refresh;
    const onFocus = () => { void refresh(); };
    const onChatChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ userId?: string; membershipChanged?: boolean }>).detail;
      if (detail?.userId === ownerId && detail.membershipChanged) void refresh();
    };
    const removeLocationListener = subscribeToOneLocationStateChanges((detail) => {
      if (detail.userId === ownerId && detail.domains.includes("circles")) void refresh();
    });
    void refresh();
    window.addEventListener("focus", onFocus);
    window.addEventListener(CIRCLE_CHAT_CHANGED, onChatChanged);
    return () => {
      active = false;
      if (refreshDirectory.current === refresh) refreshDirectory.current = null;
      removeLocationListener();
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(CIRCLE_CHAT_CHANGED, onChatChanged);
    };
  }, [directoryScope, refreshRevision]);

  const directoryReady = loaded?.scope === directoryScope;
  const circles = useMemo(() => loaded?.scope === directoryScope ? loaded.circles : [], [loaded, directoryScope]);
  useEffect(() => { onCircleCountChange?.(directoryReady ? circles.length : null); }, [directoryReady, circles.length, onCircleCountChange]);
  const normalizedSearch = search.trim().toLocaleLowerCase();
  const visibleCircles = circles.filter(circle => circle.name.toLocaleLowerCase().includes(normalizedSearch));
  const selected = circles.find((circle) => circle.id === selectedId) ?? null;
  const managedCircle = management?.scope === directoryScope && management.circleId
    ? circles.find(circle => circle.id === management.circleId) : undefined;
  const selectedCircleId = selected?.id ?? null;
  // Keep the encrypted session stable while shell/header state rerenders.
  // A new object restarts chat initialization and its long-poll connection.
  const candidateSession = useMemo(() => selectedCircleId && ownerId && token && vaultKey ? {
    circleId: selectedCircleId,
    userId: ownerId,
    vaultOwnerToken: token,
    vaultKey,
  } : null, [selectedCircleId, ownerId, token, vaultKey]);
  // Keep a bounded working set in React memory, including each thread's
  // sequence/version and uncertain-send state. Credentials never persist.
  const scope = useMemo(() => ({ ownerId, token, vaultKey, retired: new WeakSet<CircleChatSession>() }), [ownerId, token, vaultKey]);
  const epoch = useRef({ scope, value: 0 });
  if (epoch.current.scope !== scope) epoch.current = { scope, value: epoch.current.value + 1 };
  const [retained, setRetained] = useState<{ scope: typeof scope; sessions: CircleChatSession[] }>({ scope, sessions: [] });
  const sessions = useMemo(() => {
    const current = retained.scope === scope ? retained.sessions.filter(session => circles.some(circle => circle.id === session.circleId) &&
      (session.circleId === candidateSession?.circleId || !scope.retired.has(session))) : [];
    if (!candidateSession) return current;
    const selected = current.find(session => session.circleId === candidateSession.circleId) ?? candidateSession;
    return [...current.filter(session => session.circleId !== selected.circleId), selected].slice(-4);
  }, [retained, scope, circles, candidateSession]);
  useEffect(() => {
    setRetained(current => current.scope === scope && current.sessions.length === sessions.length &&
      current.sessions.every((session, index) => session === sessions[index]) ? current : { scope, sessions });
  }, [scope, sessions]);
  const session = sessions.find(session => session.circleId === selectedCircleId) ?? null;
  const sessionCircleId = session?.circleId ?? null;

  useEffect(() => {
    onThreadOpenChange?.(active && Boolean(sessionCircleId));
  }, [active, sessionCircleId, onThreadOpenChange]);

  useEffect(() => {
    if (!selectedId || !loaded || loaded.scope !== directoryScope) return;
    if (loaded.circles.some((circle) => circle.id === selectedId)) return;
    setSelectedId(null);
    if (active) writeLastMessagesSelection(ownerId, { lane: "circles", circleId: null });
  }, [active, loaded, ownerId, selectedId, directoryScope]);

  return <div className={styles.pane} data-circle-messages-pane data-active={active ? "true" : "false"} aria-hidden={!active} inert={!active}>
    <AgentDockPortal enabled={active && (!selected || !session)} visible={false} suppressed>{null}</AgentDockPortal>
    <aside className={styles.list} data-thread-open={Boolean(selected) || undefined} aria-label="Circles">
      <header className={`${peopleStyles.inboxHeader} ${styles.listHeader}`}>
        <div className={peopleStyles.inboxHeading}>
          <MessagesBackButton owner={ownerId} active={active} />
          <h1>Messages</h1>
        </div>
        <div className={peopleStyles.inboxHeaderActions}>
          {headerActions}
          <button type="button" onClick={() => openManagement()} disabled={!managementScope}
            className={peopleStyles.refreshButton} aria-label="Create circle" title="Create circle">
            <Plus aria-hidden="true" className="size-5" />
          </button>
          <button type="button" className={peopleStyles.refreshButton} aria-label="Refresh circles"
            disabled={loading || !token || !ownerId || !vaultKey} aria-busy={loading}
            onClick={() => setRefreshRevision(current => current + 1)}>
            <RefreshCw aria-hidden="true" className={`size-4${loading ? " animate-spin motion-reduce:animate-none" : ""}`} />
          </button>
          {profileAction}
        </div>
      </header>
      <div className={peopleStyles.inboxSearch}>
        <label className={peopleStyles.inboxSearchField}>
          <Search className="size-4 shrink-0" aria-hidden="true" />
          <span className="sr-only">Search circles</span>
          <input ref={searchInputRef} className={styles.searchInput} type="search" value={search} onChange={event => setSearch(event.target.value)}
            placeholder="Search circles" aria-label="Search circles" />
          {search ? (
            <button
              type="button"
              className={peopleStyles.inboxSearchClear}
              aria-label="Clear circle search"
              onClick={() => {
                setSearch("");
                searchInputRef.current?.focus();
              }}
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          ) : null}
        </label>
      </div>
      {laneSwitcher}
      <div className={styles.rows}>
      {!token || !vault?.vaultKey ? <div className={styles.empty}>
        <Lock aria-hidden="true" className="size-7" />
        <p>Unlock One to view your circles.</p>
        {user ? <button type="button" className={quietStyles.action} onClick={() => setUnlockOpen(true)}>Unlock One</button> : null}
      </div> : null}
      {token && vaultKey && !error && (!directoryReady || loading) && !circles.length ? <p role="status" className={styles.notice}>Loading circles…</p> : null}
      {error ? <div role="alert" className={styles.empty}>
        <p>Circles are unavailable.</p>
        <button type="button" className={quietStyles.action} disabled={loading || !token || !ownerId}
          onClick={() => setRefreshRevision(current => current + 1)}>Try again</button>
      </div> : null}
      {directoryReady && !loading && !error && token && vault?.vaultKey && !circles.length ? (
        <EmptyState
          className={styles.listEmptyCard}
          icon={<UsersRound aria-hidden="true" className="size-5" />}
          title="No circles yet"
          action={<div className={styles.emptyActions}>
            <Button size="flow" className={styles.singlePaneCreate} onClick={() => openManagement()}>Create a circle</Button>
            <Link href={joinCircleHref} className={quietStyles.action}>Join a circle</Link>
          </div>}
        />
      ) : null}
      {normalizedSearch && circles.length > 0 && visibleCircles.length === 0 ? (
        <EmptyState
          className={styles.listEmptyCard}
          title="No matching circles"
          description="Try another name."
          action={<div className={styles.emptyActions}>
            <button type="button" className={quietStyles.action} onClick={() => setSearch("")}>Clear search</button>
            <Button variant="ghost" size="action" onClick={() => openManagement()}>Create a circle</Button>
          </div>}
        />
      ) : null}
      {visibleCircles.map((circle) => <button key={circle.id} type="button" className={styles.row}
        aria-current={selectedId === circle.id ? "true" : undefined}
        data-selected={selectedId === circle.id || undefined} onClick={() => {
          setSelectedId(circle.id);
          writeLastMessagesSelection(ownerId, { lane: "circles", circleId: circle.id });
        }}>
        <GroupAvatar photoUrl={circle.photoUrl} />
        <span className={styles.rowText}><strong>{circle.name}</strong><span>{circle.memberCount} {circle.memberCount === 1 ? "member" : "members"}</span></span>
      </button>)}
      </div>
    </aside>
    <section className={styles.thread} data-thread-open={Boolean(selected) || undefined} aria-label={selected ? `${selected.name} messages` : "Circle messages"}>
      {selected && session ? <>
        <header className={peopleStyles.threadHeader}>
          <div className={peopleStyles.threadHeaderContent}>
          <ShellActionSurface className={`${peopleStyles.backButton} ${styles.back} !size-11`} aria-label="Back to circles" onClick={closeThread}><ArrowLeft aria-hidden="true" className="size-5" /></ShellActionSurface>
          <button type="button" onClick={() => openManagement(selected.id)} className={peopleStyles.threadIdentity} aria-label={`Open ${selected.name} circle details`}>
          <GroupAvatar photoUrl={selected.photoUrl} header />
          <div className={peopleStyles.threadTitle}><h2>{selected.name}</h2><p>{selected.memberCount} {selected.memberCount === 1 ? "member" : "members"}</p></div>
          </button>
          <div className={peopleStyles.threadHeaderActions}>
            <div ref={setChatHeaderActionsHost} className="flex items-center" data-circle-messages-alerts-host />
            <button type="button" onClick={() => openManagement(selected.id)} className={peopleStyles.headerAction} aria-label="Circle details" title="Circle members">
              <UsersRound aria-hidden="true" className="size-5" />
            </button>
            {profileAction}
          </div>
          </div>
        </header>
      </> : <EmptyState
        className={styles.threadEmptyCard}
        icon={<UsersRound aria-hidden="true" className="size-6" />}
        title="Select a circle to start chatting."
        action={managementScope ? (
          <Button size="flow" onClick={() => openManagement()}>Create a circle</Button>
        ) : null}
      />}
      {sessions.map(session => {
        const visible = active && session.circleId === selectedCircleId;
        const circle = circles.find(circle => circle.id === session.circleId)!;
        return <div key={`${epoch.current.value}:${session.circleId}`} hidden={!visible} inert={!visible} aria-hidden={!visible}
          className={visible ? "min-h-0 flex-1" : "hidden"}>
          <CircleChat session={session} circleName={circle.name} initialOpen active={visible}
            headerActionsHost={chatHeaderActionsHost}
            circleDetailsHref={circleDetailHref(circle.id)} onBackToCircles={closeThread}
            onOpenCircleDetails={() => openManagement(circle.id)}
            onAccessLost={() => {
              if (scope.retired.has(session)) return;
              scope.retired.add(session);
              setRetained(current => current.scope === scope ? { ...current } : current);
            }} collapsible={false} chatLane chatLaneTheme={theme} />
        </div>;
      })}
    </section>
    {active && management?.scope === directoryScope && managementScope && (!management.circleId || managedCircle) ? (
      <MessagesCircleManagement scope={managementScope} circle={managedCircle}
        onClose={() => setManagement(current => current === management ? null : current)}
        onCreated={async (circleId, isCurrent) => {
          const lease = management;
          const admitted = () => isCurrent() && paneActiveRef.current && managementRef.current === lease && directoryScopeRef.current === directoryScope;
          if (!admitted()) return false;
          const refreshed = await refreshDirectory.current?.(admitted);
          if (!admitted() ||
              !refreshed?.some(circle => circle.id === circleId)) return false;
          setManagement(null);
          setSearch("");
          setSelectedId(circleId);
          writeLastMessagesSelection(ownerId, { lane: "circles", circleId });
          return true;
        }}
        onRetired={circleId => {
          if (!paneActiveRef.current || managementRef.current !== management || directoryScopeRef.current !== directoryScope) return;
          for (const session of sessions) if (session.circleId === circleId) scope.retired.add(session);
          setRetained(current => current.scope === scope ? { ...current } : current);
          if (selectedId === circleId) closeThread();
          setManagement(null);
        }} />
    ) : null}
    {user && unlockOpen ? (
      <VaultUnlockDialog
        user={user}
        open={unlockOpen}
        onOpenChange={setUnlockOpen}
        onSuccess={() => setUnlockOpen(false)}
        title="Unlock One"
        description="Unlock your vault to view and message your circles."
      />
    ) : null}
  </div>;
}
