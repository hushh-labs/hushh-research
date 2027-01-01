"use client";

import { accessEnded } from "@/lib/goals/planning-display";
import { forgetUnlockedDisplay, useUnlockedDisplay } from "@/lib/cache/use-sealed-display";
import { VAULT_UNLOCK_TITLE, vaultUnlockPrompt } from "@/lib/vault/vault-copy";
import { memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CircleChatService, type CircleChatSession } from "@/lib/services/circle-chat-service";
import Link from "next/link";
import Image from "next/image";
import { useAuth } from "@/hooks/use-auth";
import { VaultContext } from "@/lib/vault/vault-context";
import { OneLocationService } from "@/lib/one-location/service";
import { subscribeToOneLocationStateChanges } from "@/lib/one-location/one-location-state-events";
import { CIRCLE_CHAT_CHANGED } from "@/lib/circle-chat/events";
import type { OneLocationCircleSummary } from "@/lib/one-location/types";
import { ROUTES } from "@/lib/navigation/routes";
import { CONNECT_CIRCLES_LIST_HREF, CONNECT_CIRCLE_ACTION_PARAM } from "@/lib/navigation/connect-routes";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { writeLastMessagesSelection } from "@/lib/direct-messages/last-selection";
import { formatConversationTime } from "@/lib/direct-messages/message-timestamps";
import { CircleChat } from "./circle-chat";
import { MessagesCircleManagement } from "@/components/direct-messages/messages-circle-management";
import { AgentDockPortal } from "@/components/agent/agent-dock";
import { MessagesBackButton } from "@/components/direct-messages/messages-back-button";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import { Button } from "@/components/ui/button";
import { ArrowLeft, Archive, ArchiveRestore, ChevronDown, FilePenLine, Lock, LogOut, MoreHorizontal, Pin, PinOff, Plus, Search, Star, Trash2, UsersRound, X } from "@/components/icons";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { useLongPress } from "@hushh/morphy/ui/hooks/use-long-press";
import { EmptyState } from "@hushh/morphy/ui/surface-primitives";
import { dispatchOneLocationStateChanged } from "@/lib/one-location/one-location-state-events";
import { toast } from "sonner";
import styles from "./circle-messages-pane.module.css";
import peopleStyles from "@/components/direct-messages/direct-messages-page.module.css";
import quietStyles from "@/components/direct-messages/messages-quiet-action.module.css";

type CirclePreview = { text: string; createdAt: string; unreadCount: number };
type CircleRowPrefs = { pinnedIds: string[]; archivedIds: string[]; favoriteIds: string[] };
type CircleInboxFilter = "all" | "unread" | "favorites";
const CIRCLE_ROW_PREFS_PREFIX = "one.messages.circle-row-prefs.v1:";

function readCircleRowPrefs(ownerId: string | null | undefined): CircleRowPrefs {
  if (!ownerId || typeof window === "undefined") return { pinnedIds: [], archivedIds: [], favoriteIds: [] };
  try {
    const raw = window.localStorage.getItem(`${CIRCLE_ROW_PREFS_PREFIX}${encodeURIComponent(ownerId)}`);
    if (!raw) return { pinnedIds: [], archivedIds: [], favoriteIds: [] };
    const parsed = JSON.parse(raw) as Partial<CircleRowPrefs>;
    return {
      pinnedIds: Array.isArray(parsed.pinnedIds) ? parsed.pinnedIds.filter((id): id is string => typeof id === "string") : [],
      archivedIds: Array.isArray(parsed.archivedIds) ? parsed.archivedIds.filter((id): id is string => typeof id === "string") : [],
      favoriteIds: Array.isArray(parsed.favoriteIds) ? parsed.favoriteIds.filter((id): id is string => typeof id === "string") : [],
    };
  } catch {
    return { pinnedIds: [], archivedIds: [], favoriteIds: [] };
  }
}

function writeCircleRowPrefs(ownerId: string | null | undefined, prefs: CircleRowPrefs): void {
  if (!ownerId || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(`${CIRCLE_ROW_PREFS_PREFIX}${encodeURIComponent(ownerId)}`, JSON.stringify(prefs));
  } catch { /* Ignore when storage is unavailable. */ }
}

const CircleInboxRow = memo(function CircleInboxRow({
  circle,
  preview,
  previewsAvailable,
  selected,
  pinned,
  archived,
  favorited,
  disabled,
  onSelect,
  onTogglePin,
  onToggleFavorite,
  onToggleArchive,
  onRequestRetire,
}: {
  circle: OneLocationCircleSummary;
  preview?: CirclePreview;
  previewsAvailable: boolean;
  selected: boolean;
  pinned: boolean;
  archived: boolean;
  favorited: boolean;
  disabled: boolean;
  onSelect: () => void;
  onTogglePin: () => void;
  onToggleFavorite: () => void;
  onToggleArchive: () => void;
  onRequestRetire: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const held = useRef(false);
  const hold = useLongPress(disabled || menuOpen, true);
  const isOwner = circle.role === "owner";
  const rowTime = preview?.createdAt ?? (previewsAvailable ? circle.createdAt : null);
  const formattedRowTime = formatConversationTime(rowTime);

  return (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <div className={peopleStyles.conversationItem} role="group" aria-label={`${circle.name} circle`}>
        <button
          type="button"
          className={`${styles.row} ${peopleStyles.conversationRow}`}
          aria-current={selected ? "true" : undefined}
          data-selected={selected || undefined}
          disabled={disabled}
          onPointerDown={(event) => {
            held.current = false;
            hold.start(event, () => {
              held.current = true;
              setMenuOpen(true);
            });
          }}
          onPointerMove={hold.move}
          onPointerUp={hold.cancel}
          onPointerCancel={hold.cancel}
          onPointerLeave={hold.cancel}
          onContextMenu={(event) => {
            event.preventDefault();
            hold.cancel();
            if (!disabled) {
              held.current = true;
              setMenuOpen(true);
            }
          }}
          onClick={(event) => {
            if (held.current && event.detail !== 0) {
              event.preventDefault();
              held.current = false;
              return;
            }
            onSelect();
          }}
        >
          <GroupAvatar photoUrl={circle.photoUrl} />
          <span className={styles.rowText}>
            <strong className="flex min-w-0 items-start gap-1.5 !overflow-visible !whitespace-normal ![text-overflow:clip]">
              <span className="min-w-0 break-words whitespace-normal">{circle.name}</span>
              {pinned && !archived ? <Pin className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" /> : null}
            </strong>
            <span className={styles.preview}>{preview?.text ?? `${circle.memberCount} ${circle.memberCount === 1 ? "member" : "members"}`}</span>
          </span>
          {formattedRowTime || (preview?.unreadCount ?? 0) > 0 ? <span className={styles.rowMeta}>
            {formattedRowTime ? <time dateTime={rowTime!}>{formattedRowTime}</time> : null}
            {preview && preview.unreadCount > 0 ? <span className={styles.unread} aria-label={`${preview.unreadCount} unread messages`}>{preview.unreadCount > 99 ? "99+" : preview.unreadCount}</span> : null}
          </span> : null}
        </button>
        <DropdownMenuTrigger asChild>
          <button type="button" className={peopleStyles.conversationOptions} aria-label="Circle options" disabled={disabled}>
            <MoreHorizontal className="size-5" aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
      </div>
      <DropdownMenuContent
        align="end"
        data-one-type-scale="16-14-12"
        data-messages-type-scale
      >
        {!archived ? (
          <DropdownMenuItem className="text-one-label [@media(max-width:767px),(any-pointer:coarse)]:min-h-11" disabled={disabled} onSelect={onTogglePin}>
            {pinned ? <PinOff className="size-4" aria-hidden="true" /> : <Pin className="size-4" aria-hidden="true" />}
            {pinned ? "Unpin circle" : "Pin circle"}
          </DropdownMenuItem>
        ) : null}
        {!archived ? (
          <DropdownMenuItem className="text-one-label [@media(max-width:767px),(any-pointer:coarse)]:min-h-11" disabled={disabled} onSelect={onToggleFavorite}>
            {favorited ? "Remove from favorites" : "Add to favorites"}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem className="text-one-label [@media(max-width:767px),(any-pointer:coarse)]:min-h-11" disabled={disabled} onSelect={onToggleArchive}>
          {archived ? <ArchiveRestore className="size-4" aria-hidden="true" /> : <Archive className="size-4" aria-hidden="true" />}
          {archived ? "Unarchive circle" : "Archive circle"}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem className="text-one-label [@media(max-width:767px),(any-pointer:coarse)]:min-h-11" variant="destructive" disabled={disabled} onSelect={onRequestRetire}>
          {isOwner ? <Trash2 className="size-4" aria-hidden="true" /> : <LogOut className="size-4" aria-hidden="true" />}
          {isOwner ? "Delete circle" : "Leave circle"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
});

function GroupAvatar({ photoUrl, header = false }: { photoUrl?: string | null; header?: boolean }) {
  return <span className={`${styles.groupAvatar} ${header ? styles.headerAvatar : ""}`} aria-hidden="true">
    <span className={styles.groupAvatarFront}>{photoUrl ? <Image src={photoUrl} alt="" width={33} height={33} unoptimized /> : <UsersRound className="size-5" />}</span>
  </span>;
}

/** The Chat lane reuses the same Circle membership and encrypted thread as Connect. */
export const CircleMessagesPane = memo(function CircleMessagesPane({ active = true, initialCircleId = null, onThreadOpenChange, onCircleCountChange, laneSwitcher, headerActions, profileAction, theme = "light" }: {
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
  const [loaded, setLoaded] = useState<{ scope: typeof directoryScope; circles: OneLocationCircleSummary[]; previews?: Record<string, CirclePreview>; previewsAvailable: boolean } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(initialCircleId);
  const [loadingScope, setLoadingScope] = useState<typeof directoryScope | null>(null);
  const [errorScope, setErrorScope] = useState<typeof directoryScope | null>(null);
  const loading = loadingScope === directoryScope;
  const error = errorScope === directoryScope;
  const [search, setSearch] = useState("");
  const [circleFilterState, setCircleFilterState] = useState<{ ownerId: string | null; value: CircleInboxFilter }>(() => ({
    ownerId: ownerId ?? null,
    value: "all",
  }));
  const circleFilter = circleFilterState.ownerId === (ownerId ?? null) ? circleFilterState.value : "all";
  const setCircleFilter = (value: CircleInboxFilter) => setCircleFilterState({ ownerId: ownerId ?? null, value });
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [showArchivedCircles, setShowArchivedCircles] = useState(false);
  const [showStarredCircles, setShowStarredCircles] = useState(false);
  const [rowPrefsState, setRowPrefsState] = useState<{ ownerId: string | null; prefs: CircleRowPrefs }>(() => ({
    ownerId: ownerId ?? null,
    prefs: readCircleRowPrefs(ownerId),
  }));
  const rowPrefs = useMemo(
    () => (rowPrefsState.ownerId === (ownerId ?? null) ? rowPrefsState.prefs : readCircleRowPrefs(ownerId)),
    [ownerId, rowPrefsState],
  );
  const updateRowPrefs = (updater: (current: CircleRowPrefs) => CircleRowPrefs) => {
    const next = updater(rowPrefs);
    setRowPrefsState({ ownerId: ownerId ?? null, prefs: next });
    writeCircleRowPrefs(ownerId, next);
  };
  const [retireRequest, setRetireRequest] = useState<OneLocationCircleSummary | null>(null);
  const [retiringCircle, setRetiringCircle] = useState(false);
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [chatHeaderActionsHost, setChatHeaderActionsHost] = useState<HTMLDivElement | null>(null);
  const [management, setManagement] = useState<{ scope: typeof directoryScope; circleId: string | null } | null>(null);
  const managementRef = useRef(management); managementRef.current = management;
  const paneActiveRef = useRef(active); paneActiveRef.current = active;
  const previewCache = useRef<{ scope: typeof directoryScope; previews: Record<string, CirclePreview> } | null>(null);
  if (previewCache.current?.scope !== directoryScope) previewCache.current = null;
  const directoryScopeRef = useRef(directoryScope); directoryScopeRef.current = directoryScope;
  const refreshDirectory = useRef<((isCurrent?: () => boolean) => Promise<OneLocationCircleSummary[] | null>) | null>(null);
  const managementScope = useMemo(() => ownerId && token && vaultKey ? { ownerId, token, vaultKey } : null, [ownerId, token, vaultKey]);
  const openManagement = (circleId: string | null = null) => {
    if (active && managementScope) setManagement({ scope: directoryScope, circleId });
  };

  const joinCircleHref = `${CONNECT_CIRCLES_LIST_HREF}&${CONNECT_CIRCLE_ACTION_PARAM}=join-circle`;

  const closeThread = () => {
    setSelectedId(null);
    if (paneActiveRef.current) {
      writeLastMessagesSelection(ownerId, { lane: "circles", circleId: null });
    }
  };

  useEffect(() => {
    if (initialCircleId) setSelectedId(initialCircleId);
  }, [initialCircleId]);

  useEffect(() => {
    if (!active) setManagement(null);
  }, [active]);
  useEffect(() => subscribeAuthSessionGeneration(() => {
    setSelectedId(null);
    setManagement(null);
    setCircleFilterState({ ownerId: null, value: "all" });
  }), []);

  useBackLayer(ROUTES.ONE_MESSAGES, active && selectedId ? 1 : 0, () => {
    closeThread();
    return true;
  });

  useEffect(() => {
    const { token, ownerId, vaultKey } = directoryScope;
    if (!token || !ownerId || !vaultKey) return;
    let active = true;
    let requestVersion = 0;
    const inboxReads = new Map<string, ReturnType<typeof CircleChatService.inbox>>();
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
        let previews: Record<string, CirclePreview> = previewCache.current?.scope === directoryScope ? previewCache.current.previews : {};
        let previewsAvailable = true;
        try {
          const ids = circles.map(circle => circle.id).sort();
          const key = JSON.stringify(ids);
          let read = inboxReads.get(key);
          if (!read) {
            read = CircleChatService.inbox({ userId: ownerId, vaultOwnerToken: token, vaultKey }, ids).finally(() => { if (inboxReads.get(key) === read) inboxReads.delete(key); });
            inboxReads.set(key, read);
          }
          const inbox = await read;
          previews = {};
          const admitted = new Set(circles.map(circle => circle.id));
          await Promise.all(inbox.items.filter(item => admitted.has(item.circleId)).map(async item => {
            let text = "Encrypted message";
            if (item.latest.deletedForEveryoneAt) text = "This message was deleted.";
            else try {
              const content = await CircleChatService.preview({ circleId: item.circleId, userId: ownerId, vaultOwnerToken: token, vaultKey }, item.latest);
              text = content.text.trim() || content.attachment?.name || (content.image ? "Photo" : "Message");
            } catch { /* Keep metadata readable when this device cannot open old keys. */ }
            previews[item.circleId] = { text: Array.from(text).slice(0, 160).join(""), createdAt: item.latest.createdAt, unreadCount: item.unreadCount };
          }));
        } catch {
          previewsAvailable = false;
        }
        if (!active || version !== requestVersion || !isCurrent()) return null;
        if (previewsAvailable) {
          previewCache.current = { scope: directoryScope, previews };
        }
        setLoaded({ scope: directoryScope, circles, previews, previewsAvailable });
        setErrorScope(null);
        return circles;
      } catch (cause) {
        if (accessEnded(cause)) forgetUnlockedDisplay(ownerId, "circle-inbox");
        if (active && version === requestVersion && isCurrent()) setErrorScope(directoryScope);
        return null;
      } finally {
        if (active && version === requestVersion) setLoadingScope(current => current === directoryScope ? null : current);
      }
    };
    refreshDirectory.current = refresh;
    const onFocus = () => { void refresh(); };
    const onChatChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ userId?: string; membershipChanged?: boolean; messagesChanged?: boolean }>).detail;
      if (detail?.userId === ownerId && (detail.membershipChanged || detail.messagesChanged)) { inboxReads.clear(); void refresh(); }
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
  const inbox = useMemo(() => loaded?.scope === directoryScope
    ? { circles: loaded.circles, previews: loaded.previews, previewsAvailable: loaded.previewsAvailable } : null, [loaded, directoryScope]);
  const shownInbox = useUnlockedDisplay(token && vaultKey ? ownerId : null, "circle-inbox", inbox);
  const circles = useMemo(() => shownInbox?.circles ?? [], [shownInbox]);
  const previews = shownInbox?.previews;
  const inboxProjectionError = directoryReady && loaded.previewsAvailable === false;
  useEffect(() => { onCircleCountChange?.(directoryReady ? circles.length : null); }, [directoryReady, circles.length, onCircleCountChange]);
  const normalizedSearch = search.trim().toLocaleLowerCase();
  const pinnedSet = useMemo(() => new Set(rowPrefs.pinnedIds), [rowPrefs.pinnedIds]);
  const archivedSet = useMemo(() => new Set(rowPrefs.archivedIds), [rowPrefs.archivedIds]);
  const favoriteSet = useMemo(() => new Set(rowPrefs.favoriteIds), [rowPrefs.favoriteIds]);
  const archivedCircleCount = useMemo(
    () => circles.filter((circle) => archivedSet.has(circle.id)).length,
    [circles, archivedSet],
  );
  const visibleCircles = useMemo(() => {
    const filtered = circles.filter((circle) => {
      if (circleFilter === "unread") {
        if (inboxProjectionError || archivedSet.has(circle.id) || (previews?.[circle.id]?.unreadCount ?? 0) <= 0) {
          return false;
        }
      }
      if (circleFilter === "favorites") {
        if (archivedSet.has(circle.id) || !favoriteSet.has(circle.id)) {
          return false;
        }
      }
      if (normalizedSearch) {
        return circle.name.toLocaleLowerCase().includes(normalizedSearch);
      }
      if (circleFilter !== "all") {
        return true;
      }
      return showArchivedCircles ? archivedSet.has(circle.id) : !archivedSet.has(circle.id);
    });
    return [...filtered].sort((left, right) => {
      const leftPinned = !archivedSet.has(left.id) && pinnedSet.has(left.id) ? 1 : 0;
      const rightPinned = !archivedSet.has(right.id) && pinnedSet.has(right.id) ? 1 : 0;
      return rightPinned - leftPinned;
    });
  }, [circles, previews, circleFilter, inboxProjectionError, normalizedSearch, showArchivedCircles, archivedSet, favoriteSet, pinnedSet]);
  const togglePinCircle = (circleId: string) => {
    updateRowPrefs((current) => {
      const nextPinned = current.pinnedIds.includes(circleId)
        ? current.pinnedIds.filter((id) => id !== circleId)
        : [circleId, ...current.pinnedIds];
      return { ...current, pinnedIds: nextPinned };
    });
  };
  const toggleFavoriteCircle = (circleId: string) => {
    updateRowPrefs((current) => {
      const nextFavorites = current.favoriteIds.includes(circleId)
        ? current.favoriteIds.filter((id) => id !== circleId)
        : [circleId, ...current.favoriteIds];
      return { ...current, favoriteIds: nextFavorites };
    });
  };
  const toggleArchiveCircle = (circleId: string) => {
    const willArchive = !archivedSet.has(circleId);
    updateRowPrefs((current) => ({
      ...current,
      pinnedIds: willArchive ? current.pinnedIds.filter((id) => id !== circleId) : current.pinnedIds,
      archivedIds: willArchive
        ? [circleId, ...current.archivedIds.filter((id) => id !== circleId)]
        : current.archivedIds.filter((id) => id !== circleId),
    }));
    if (willArchive && selectedId === circleId) {
      closeThread();
    }
  };
  const confirmRetireCircle = async () => {
    if (!retireRequest || !token || !ownerId || retiringCircle) return;
    const target = retireRequest;
    const isOwner = target.role === "owner";
    setRetiringCircle(true);
    try {
      if (isOwner) {
        await OneLocationService.deleteNamedCircle({ vaultOwnerToken: token, circleId: target.id });
      } else {
        await OneLocationService.leaveNamedCircle({ vaultOwnerToken: token, circleId: target.id });
      }
      updateRowPrefs((current) => ({
        pinnedIds: current.pinnedIds.filter((id) => id !== target.id),
        archivedIds: current.archivedIds.filter((id) => id !== target.id),
        favoriteIds: current.favoriteIds.filter((id) => id !== target.id),
      }));
      if (selectedId === target.id) {
        closeThread();
      }
      dispatchOneLocationStateChanged(ownerId, ["circles"], {
        notificationType: isOwner ? "location_circle_deleted" : "location_circle_member_removed",
        circleId: target.id,
      });
      setRetireRequest(null);
      setRefreshRevision((current) => current + 1);
    } catch (err) {
      const message = err instanceof Error && err.message.trim()
        ? err.message
        : isOwner
          ? "Could not delete this circle."
          : "Could not leave this circle.";
      toast.error(message);
    } finally {
      setRetiringCircle(false);
    }
  };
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
    if (active && sessionCircleId) writeLastMessagesSelection(ownerId, { lane: "circles", circleId: sessionCircleId });
  }, [active, ownerId, sessionCircleId]);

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
    <aside className={styles.list} data-lane-list="circles" data-thread-open={Boolean(selected) || undefined} aria-label="Circles">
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
          {profileAction}
        </div>
      </header>
      <div className={peopleStyles.inboxSearch}>
        <label className={peopleStyles.inboxSearchField}>
          <Search className="size-[18px] shrink-0" aria-hidden="true" />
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
      <div role="group" aria-label="Filter Circles chats" className={peopleStyles.inboxFilterBar}>
        {(["all", "unread", "favorites"] as const).map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={!showArchivedCircles && !showStarredCircles && circleFilter === value}
            className={`${peopleStyles.inboxFilterChip} border transition-colors active:bg-muted/70 focus-visible:outline-2 focus-visible:outline-offset-2 ${!showArchivedCircles && !showStarredCircles && circleFilter === value ? "border-[color:var(--chat-accent)]/35 bg-[color:var(--chat-blue-tint)] text-[color:var(--chat-accent-ink,var(--chat-accent))]" : "border-[color:var(--chat-line)] bg-transparent text-[color:var(--chat-muted)] hover:bg-[color:var(--chat-surface-2)] hover:text-[color:var(--chat-text)]"}`}
            onClick={() => {
              setShowArchivedCircles(false);
              setShowStarredCircles(false);
              setCircleFilter(value);
            }}
          >
            {value === "all" ? "All" : value === "unread" ? "Unread" : "Favorites"}
          </button>
        ))}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className={peopleStyles.inboxFilterMoreButton}
              aria-label="More circle lists"
              title="More lists"
            >
              <ChevronDown className="h-4 w-4" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            sideOffset={6}
            className={peopleStyles.inboxOverflowMenu}
            data-one-type-scale="16-14-12"
            data-messages-type-scale
          >
            <DropdownMenuItem
              onSelect={() => {
                setCircleFilter("all");
                setShowStarredCircles(false);
                setShowArchivedCircles((value) => !value);
              }}
            >
              <Archive className="h-4 w-4" aria-hidden="true" />
              <span className="flex-1">{showArchivedCircles ? "Active circles" : "Archived"}</span>
              <span className={peopleStyles.inboxOverflowBadge}>{archivedCircleCount}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                setCircleFilter("all");
                setShowArchivedCircles(false);
                setShowStarredCircles(true);
              }}
            >
              <Star className="h-4 w-4" aria-hidden="true" />
              <span className="flex-1">Starred messages</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {circleFilter !== "all" || showArchivedCircles || showStarredCircles ? (
          <button
            type="button"
            className={peopleStyles.inboxFilterShowAll}
            onClick={() => {
              setCircleFilter("all");
              setShowArchivedCircles(false);
              setShowStarredCircles(false);
            }}
          >
            Show all
          </button>
        ) : null}
      </div>
      <div className={styles.rows}>
      {showStarredCircles ? (
        <>
          <div className="px-3 pb-1.5 pt-1">
            <button
              type="button"
              onClick={() => setShowStarredCircles(false)}
              className="flex w-full items-center justify-between rounded-[12px] px-3 py-2 text-[length:var(--one-type-label-size,14px)] font-medium text-foreground transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            >
              <span className="flex items-center gap-2">
                <Star className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                <span>Back to active circles</span>
              </span>
            </button>
          </div>
          <EmptyState
            className={styles.listEmptyCard}
            icon={<Star aria-hidden="true" className="size-5" />}
            title="No starred messages yet"
            description="Starred circle messages will appear here."
          />
        </>
      ) : <>
      {!normalizedSearch && circleFilter === "all" && (archivedCircleCount > 0 || showArchivedCircles) ? (
        <div className="px-3 pb-1.5 pt-1">
          <button
            type="button"
            onClick={() => setShowArchivedCircles((value) => !value)}
            className="flex w-full items-center justify-between rounded-[12px] px-3 py-2 text-[length:var(--one-type-label-size,14px)] font-medium text-foreground transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
          >
            <span className="flex items-center gap-2">
              <Archive className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              <span>{showArchivedCircles ? "Back to active circles" : "Archived"}</span>
            </span>
            {!showArchivedCircles ? (
              <span className="text-[12px] tabular-nums text-muted-foreground">
                {archivedCircleCount}
              </span>
            ) : null}
          </button>
        </div>
      ) : null}
      {showArchivedCircles && archivedCircleCount === 0 ? (
        <EmptyState
          className={styles.listEmptyCard}
          icon={<Archive aria-hidden="true" className="size-5" />}
          title="No archived circles"
          description="Circles you archive will appear here."
        />
      ) : null}
      {!token || !vault?.vaultKey ? <div className={styles.empty}>
        <Lock aria-hidden="true" className="size-7" />
        <p>{vaultUnlockPrompt("to view your circles.")}</p>
        {user ? <button type="button" className={quietStyles.action} onClick={() => setUnlockOpen(true)}>{VAULT_UNLOCK_TITLE}</button> : null}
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
      {circleFilter === "unread" && inboxProjectionError && !error && !loading ? (
        <div role="alert" className={styles.empty}>
          <p>Unread circles are unavailable.</p>
          <div className={styles.emptyActions}>
            <button type="button" className={quietStyles.action} disabled={loading || !token || !ownerId}
              onClick={() => setRefreshRevision(current => current + 1)}>Try again</button>
            <button type="button" className={quietStyles.action} onClick={() => setCircleFilter("all")}>Show all circles</button>
          </div>
        </div>
      ) : null}
      {!normalizedSearch && circleFilter === "unread" && !inboxProjectionError && directoryReady && !loading && !error && circles.length > 0 && visibleCircles.length === 0 ? (
        <EmptyState
          className={styles.listEmptyCard}
          title="No unread circles"
          description="You're all caught up."
          action={<button type="button" className={quietStyles.action} onClick={() => setCircleFilter("all")}>Show all circles</button>}
        />
      ) : null}
      {!normalizedSearch && circleFilter === "favorites" && directoryReady && !loading && !error && circles.length > 0 && visibleCircles.length === 0 ? (
        <EmptyState
          className={styles.listEmptyCard}
          title="No favorite circles"
          description="Add a circle to favorites from its menu."
          action={<button type="button" className={quietStyles.action} onClick={() => setCircleFilter("all")}>Show all circles</button>}
        />
      ) : null}
      {normalizedSearch && !(circleFilter === "unread" && inboxProjectionError) && circles.length > 0 && visibleCircles.length === 0 ? (
        <EmptyState
          className={styles.listEmptyCard}
          title="No matching circles"
          description={circleFilter === "unread" ? "No unread circles match that name." : circleFilter === "favorites" ? "No favorite circles match that name." : "Try another name."}
          action={<div className={styles.emptyActions}>
            <button type="button" className={quietStyles.action} onClick={() => setSearch("")}>Clear search</button>
            {circleFilter !== "all" ? (
              <button type="button" className={quietStyles.action} onClick={() => setCircleFilter("all")}>Show all circles</button>
            ) : (
              <Button variant="ghost" size="action" onClick={() => openManagement()}>Create a circle</Button>
            )}
          </div>}
        />
      ) : null}
      {visibleCircles.map((circle) => (
        <CircleInboxRow
          key={circle.id}
          circle={circle}
          preview={previews?.[circle.id]}
          previewsAvailable={shownInbox?.previewsAvailable === true}
          selected={selectedId === circle.id}
          pinned={pinnedSet.has(circle.id)}
          archived={archivedSet.has(circle.id)}
          favorited={favoriteSet.has(circle.id)}
          disabled={retiringCircle}
          onSelect={() => {
            setSelectedId(circle.id);
            writeLastMessagesSelection(ownerId, { lane: "circles", circleId: circle.id });
          }}
          onTogglePin={() => togglePinCircle(circle.id)}
          onToggleFavorite={() => toggleFavoriteCircle(circle.id)}
          onToggleArchive={() => toggleArchiveCircle(circle.id)}
          onRequestRetire={() => setRetireRequest(circle)}
        />
      ))}
      </>}
      </div>
    </aside>
    <section className={styles.thread} data-thread-open={Boolean(selected) || undefined} aria-label={selected ? `${selected.name} messages` : "Circle messages"}>
      {selected && session ? <>
        <header className={peopleStyles.threadHeader}>
          <div className={peopleStyles.threadHeaderContent}>
          <ShellActionSurface className={`${peopleStyles.backButton} ${styles.back} !size-11`} aria-label="Back to circles" title="Back to circles" onClick={closeThread}><ArrowLeft aria-hidden="true" className="size-5" /></ShellActionSurface>
          <button type="button" onClick={() => openManagement(selected.id)} className={peopleStyles.threadIdentity} aria-label={`Open ${selected.name} circle details`}>
          <GroupAvatar photoUrl={selected.photoUrl} header />
          <div className={peopleStyles.threadTitle}><h2>{selected.name}</h2><p>{selected.memberCount} {selected.memberCount === 1 ? "member" : "members"}</p></div>
          </button>
          <div className={peopleStyles.threadHeaderActions}>
            <div ref={setChatHeaderActionsHost} className="flex items-center" data-circle-messages-alerts-host />
            {profileAction ? <span className={peopleStyles.threadProfileAction}>{profileAction}</span> : null}
          </div>
          </div>
        </header>
      </> : <EmptyState
        className={styles.threadEmptyCard}
        icon={
          <svg
            viewBox="0 0 160 156"
            fill="none"
            className={styles.threadEmptyIllustration}
            aria-hidden="true"
          >
            <defs>
              <radialGradient id="circle-empty-ground-shadow" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#6E99CC" stopOpacity="0.34" />
                <stop offset="55%" stopColor="#8BB2E0" stopOpacity="0.14" />
                <stop offset="100%" stopColor="#6E99CC" stopOpacity="0" />
              </radialGradient>
              <radialGradient id="circle-empty-side-head" cx="34%" cy="28%" r="68%">
                <stop offset="0%" stopColor="#7AC2FF" />
                <stop offset="38%" stopColor="#3B9EFF" />
                <stop offset="82%" stopColor="#0B6CE8" />
                <stop offset="100%" stopColor="#064FB5" />
              </radialGradient>
              <radialGradient id="circle-empty-side-body" cx="35%" cy="22%" r="76%">
                <stop offset="0%" stopColor="#6BB8FF" />
                <stop offset="40%" stopColor="#3B9EFF" />
                <stop offset="84%" stopColor="#0B6CE8" />
                <stop offset="100%" stopColor="#064BB0" />
              </radialGradient>
              <radialGradient id="circle-empty-center-head" cx="34%" cy="26%" r="70%">
                <stop offset="0%" stopColor="#6BB8FF" />
                <stop offset="36%" stopColor="#2892FF" />
                <stop offset="80%" stopColor="#0062E6" />
                <stop offset="100%" stopColor="#0044AD" />
              </radialGradient>
              <radialGradient id="circle-empty-center-body" cx="36%" cy="20%" r="78%">
                <stop offset="0%" stopColor="#5AAEFF" />
                <stop offset="38%" stopColor="#2892FF" />
                <stop offset="82%" stopColor="#0062E6" />
                <stop offset="100%" stopColor="#0041A6" />
              </radialGradient>
              <radialGradient id="circle-empty-specular" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.72" />
                <stop offset="60%" stopColor="#FFFFFF" stopOpacity="0.18" />
                <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
              </radialGradient>
              <linearGradient id="circle-empty-back-bubble" x1="26" y1="20" x2="76" y2="68" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#DFF0FF" />
                <stop offset="42%" stopColor="#C6E2FF" />
                <stop offset="100%" stopColor="#9BC7F8" />
              </linearGradient>
              <linearGradient id="circle-empty-back-rim" x1="26" y1="18" x2="78" y2="68" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.95" />
                <stop offset="55%" stopColor="#C9E3FF" stopOpacity="0.7" />
                <stop offset="100%" stopColor="#86B7F0" stopOpacity="0.85" />
              </linearGradient>
              <linearGradient id="circle-empty-front-bubble" x1="68" y1="6" x2="124" y2="60" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#5EB3FF" />
                <stop offset="35%" stopColor="#3399FF" />
                <stop offset="78%" stopColor="#0066EB" />
                <stop offset="100%" stopColor="#004BB8" />
              </linearGradient>
              <radialGradient id="circle-empty-front-gloss" cx="44%" cy="18%" r="54%">
                <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.6" />
                <stop offset="50%" stopColor="#9CD3FF" stopOpacity="0.18" />
                <stop offset="100%" stopColor="#3399FF" stopOpacity="0" />
              </radialGradient>
              <linearGradient id="circle-empty-front-rim" x1="66" y1="6" x2="126" y2="62" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#9AD6FF" stopOpacity="0.92" />
                <stop offset="48%" stopColor="#3399FF" stopOpacity="0.35" />
                <stop offset="100%" stopColor="#003D9E" stopOpacity="0.7" />
              </linearGradient>
              <radialGradient id="circle-empty-dot" cx="38%" cy="32%" r="65%">
                <stop offset="0%" stopColor="#FFFFFF" />
                <stop offset="70%" stopColor="#F2F7FF" />
                <stop offset="100%" stopColor="#CBE0FA" />
              </radialGradient>
              <filter id="circle-empty-center-shadow" x="34" y="56" width="92" height="96" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
                <feDropShadow dx="0" dy="4" stdDeviation="4.5" floodColor="#003E99" floodOpacity="0.24" />
              </filter>
              <filter id="circle-empty-side-shadow" x="8" y="68" width="144" height="80" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
                <feDropShadow dx="0" dy="3" stdDeviation="3.5" floodColor="#004BB5" floodOpacity="0.16" />
              </filter>
              <filter id="circle-empty-front-shadow" x="50" y="0" width="96" height="82" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
                <feDropShadow dx="-2" dy="5" stdDeviation="4.5" floodColor="#004EC2" floodOpacity="0.24" />
              </filter>
              <filter id="circle-empty-back-shadow" x="14" y="10" width="84" height="72" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
                <feDropShadow dx="0" dy="4" stdDeviation="3.5" floodColor="#5B8DD0" floodOpacity="0.16" />
              </filter>
              <filter id="circle-empty-dot-shadow" x="-30%" y="-30%" width="160%" height="180%">
                <feDropShadow dx="0" dy="1.2" stdDeviation="1" floodColor="#003899" floodOpacity="0.34" />
              </filter>
            </defs>
            <ellipse cx="80" cy="143" rx="54" ry="8.5" fill="url(#circle-empty-ground-shadow)" />
            <g>
              <g filter="url(#circle-empty-side-shadow)">
                <g>
                  <path d="M21 125.5C21 114.2 30.8 106.5 43 106.5C55.2 106.5 65 114.2 65 125.5C65 130.6 61.5 134 56 134H30C24.5 134 21 130.6 21 125.5Z" fill="url(#circle-empty-side-body)" />
                  <ellipse cx="36" cy="113.5" rx="9" ry="4" transform="rotate(-14 36 113.5)" fill="url(#circle-empty-specular)" />
                  <circle cx="43" cy="91.5" r="12.5" fill="url(#circle-empty-side-head)" />
                  <ellipse cx="38.5" cy="86.2" rx="4.6" ry="2.8" transform="rotate(-28 38.5 86.2)" fill="url(#circle-empty-specular)" />
                </g>
                <g>
                  <path d="M95 125.5C95 114.2 104.8 106.5 117 106.5C129.2 106.5 139 114.2 139 125.5C139 130.6 135.5 134 130 134H104C98.5 134 95 130.6 95 125.5Z" fill="url(#circle-empty-side-body)" />
                  <ellipse cx="110" cy="113.5" rx="9" ry="4" transform="rotate(-14 110 113.5)" fill="url(#circle-empty-specular)" />
                  <circle cx="117" cy="91.5" r="12.5" fill="url(#circle-empty-side-head)" />
                  <ellipse cx="112.5" cy="86.2" rx="4.6" ry="2.8" transform="rotate(-28 112.5 86.2)" fill="url(#circle-empty-specular)" />
                </g>
              </g>
              <g filter="url(#circle-empty-center-shadow)">
                <path d="M50.5 128.5C50.5 113.8 63.4 103.5 80 103.5C96.6 103.5 109.5 113.8 109.5 128.5C109.5 134.8 105.2 139 98.2 139H61.8C54.8 139 50.5 134.8 50.5 128.5Z" fill="url(#circle-empty-center-body)" />
                <ellipse cx="70" cy="112.5" rx="12" ry="5" transform="rotate(-14 70 112.5)" fill="url(#circle-empty-specular)" />
                <path d="M62 136.8H98C101.8 136.8 104.8 135.2 106.4 132.8C104.2 134.6 101.2 135.5 97.6 135.5H62.4C58.8 135.5 55.8 134.6 53.6 132.8C55.2 135.2 58.2 136.8 62 136.8Z" fill="#6BC0FF" fillOpacity="0.32" />
                <circle cx="80" cy="84" r="15.8" fill="url(#circle-empty-center-head)" />
                <ellipse cx="74.2" cy="77.2" rx="5.8" ry="3.5" transform="rotate(-28 74.2 77.2)" fill="url(#circle-empty-specular)" />
              </g>
            </g>
            <g className={styles.threadEmptyBubblesFloat}>
              <g filter="url(#circle-empty-back-shadow)">
                <path d="M53.5 20C38.3 20 26 30.1 26 42.6C26 48.2 28.45 53.35 32.55 57.3C32.25 60.35 31.2 63.65 29.95 66.25C29.58 67.02 30.28 67.85 31.1 67.65C34.2 66.9 38.2 65.15 41.5 62.9C45.2 64.45 49.25 65.2 53.5 65.2C68.7 65.2 81 55.1 81 42.6C81 30.1 68.7 20 53.5 20Z" fill="url(#circle-empty-back-bubble)" stroke="url(#circle-empty-back-rim)" strokeWidth="1.25" />
                <ellipse cx="48" cy="31.5" rx="15" ry="6.5" fill="url(#circle-empty-specular)" />
              </g>
              <g filter="url(#circle-empty-front-shadow)">
                <path d="M97 8C78.2 8 63 20.3 63 35.5C63 50.7 78.2 63 97 63C102.2 63 107.15 62 111.6 60.2C115.6 62.95 120.5 65.05 124.25 65.85C125.25 66.06 126.08 65.08 125.68 64.12C124.3 60.85 123.15 56.8 122.85 53.1C127.9 48.35 131 42.2 131 35.5C131 20.3 115.8 8 97 8Z" fill="url(#circle-empty-front-bubble)" stroke="url(#circle-empty-front-rim)" strokeWidth="1.25" />
                <path d="M97 10.8C80.8 10.8 68 20.4 66.6 32.8C72.8 25.4 84 21.4 97 21.4C110 21.4 121.2 25.4 127.4 32.8C126 20.4 113.2 10.8 97 10.8Z" fill="url(#circle-empty-front-gloss)" />
                <path d="M80 57.5C85 59.6 90.8 60.8 97 60.8C112.2 60.8 124.8 52 127.8 40.5C124 50.2 112 58.2 97 58.2C91 58.2 85.2 58 80 57.5Z" fill="#66BFFF" fillOpacity="0.28" />
                <g filter="url(#circle-empty-dot-shadow)">
                  <circle cx="82.5" cy="35.6" r="4.3" fill="url(#circle-empty-dot)" />
                  <circle cx="97" cy="35.6" r="4.3" fill="url(#circle-empty-dot)" />
                  <circle cx="111.5" cy="35.6" r="4.3" fill="url(#circle-empty-dot)" />
                </g>
              </g>
            </g>
          </svg>
        }
        title="Start a circle conversation"
        action={managementScope ? (
          <Button size="flow" onClick={() => openManagement()}>
            <FilePenLine className="size-4" aria-hidden="true" />
            Create a circle
          </Button>
        ) : null}
      />}
      {sessions.map(session => {
        const visible = active && session.circleId === selectedCircleId;
        const circle = circles.find(circle => circle.id === session.circleId)!;
        return <div key={`${epoch.current.value}:${session.circleId}`} hidden={!visible} inert={!visible} aria-hidden={!visible}
          className={visible ? "min-h-0 flex-1" : "hidden"}>
          <CircleChat session={session} circleName={circle.name} initialOpen active={visible}
            headerActionsHost={chatHeaderActionsHost}
            onBackToCircles={closeThread}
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
    <AlertDialog open={Boolean(retireRequest)} onOpenChange={(open) => { if (!open && !retiringCircle) setRetireRequest(null); }}>
      <AlertDialogContent data-one-type-scale="16-14-12" data-messages-type-scale>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {retireRequest?.role === "owner"
              ? `Delete “${retireRequest.name}”?`
              : `Leave “${retireRequest?.name ?? "this circle"}”?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {retireRequest?.role === "owner"
              ? "This removes the circle for everyone."
              : "Circle shares with you will stop. Direct shares stay unchanged."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={retiringCircle}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={retiringCircle}
            onClick={(event) => {
              event.preventDefault();
              void confirmRetireCircle();
            }}
          >
            {retiringCircle
              ? retireRequest?.role === "owner"
                ? "Deleting…"
                : "Leaving…"
              : retireRequest?.role === "owner"
                ? "Delete circle"
                : "Leave circle"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    {user && unlockOpen ? (
      <VaultUnlockDialog
        user={user}
        open={unlockOpen}
        onOpenChange={setUnlockOpen}
        onSuccess={() => setUnlockOpen(false)}
        title={VAULT_UNLOCK_TITLE}
        description="Unlock your vault to view and message your circles."
      />
    ) : null}
  </div>;
});
