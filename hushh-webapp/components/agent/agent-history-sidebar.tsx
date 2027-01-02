"use client";

import { FormEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { afterMotion, isMotionActive } from "@hushh/morphy/physics/motion-activity";
import { useShortcutIconMotion } from "@hushh/morphy/ui/hooks/use-shortcut-icon-motion";
import {
  ConnectorsShortcutIcon,
  CheckIcon as Check,
  DownloadAppIcon,
  Laptop,
  Lock,
  MessageSquareIcon as MessageSquare,
  DotsThreeIcon as MoreHorizontal,
  Loader2Icon as Loader2,
  PanelLeftOpenIcon as PanelLeftOpen,
  PencilIcon as Pencil,
  PlusIcon as Plus,
  SearchIcon as Search,
  Trash2,
  XIcon as X,
} from "@/components/icons";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { SearchClearButton } from "@/components/app-ui/search-clear-button";
import { SidePanelMotionBody } from "@/components/app-ui/side-panel-motion";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { AnimatedMenuCrossIcon } from "@/components/agent/animated-menu-cross-icon";
import { HusshOneLockup } from "@/components/brand/hussh-one-lockup";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import type { ChatHistorySearch } from "@/lib/agent/use-chat-history-search";
import type { AgentChatSearchResult } from "@/lib/services/agent-chat-client";
import type { AgentChatConversation } from "@/lib/services/agent-chat-client";
import { isUntitledConversationTitle } from "@/lib/agent/agent-chat-history-cache";
import {
  filterVisibleUnifiedConversations,
  getChatOriginMeta,
  isChatOrigin,
  resolveChatOrigin,
  type ChatOrigin,
} from "@/lib/agent/chat-origin-labels";
import { parseChatTimestamp } from "@/lib/agent/chat-time-separators";
import { isDesktopRuntime } from "@/lib/desktop/runtime";
import { cn } from "@/lib/utils";

type AgentHistorySidebarProps = {
  conversations: AgentChatConversation[];
  /** Server-reported total focused chat count when the visible page is capped. */
  totalFocusedCount?: number | null;
  search?: ChatHistorySearch;
  onSelectSearchResult?: (result: AgentChatSearchResult) => void;
  activeConversationId: string | null;
  loading?: boolean;
  disabled?: boolean;
  /** Local draft reset can remain available while saved history is locked. */
  createNewDisabled?: boolean;
  readOnly?: boolean;
  actionPendingId?: string | null;
  className?: string;
  collapsed?: boolean;
  drawerOpen?: boolean;
  mode?: "desktop" | "mobile";
  hideCloseButton?: boolean;
  closeControl?: ReactNode;
  /**
   * Which agent is on screen beside this list.
   *
   * Every row here belongs to One. Puppy One keeps its transcript on the
   * owner's machine and contributes none, so with Puppy showing a list headed
   * only "Chats" reads either as "my on-device chats are saved into One's
   * cloud history" or as "the local chat I am having is one of these rows".
   * Neither is true, and the list is not hidden in Puppy mode because the
   * desktop aside is a 288px flex sibling: unmounting it would slide the whole
   * workspace sideways on every toggle, and it is the only route back to a One
   * conversation.
   */
  surface?: "one" | "puppy";
  /** Origin owned by this sidebar's write handlers. Cross-origin rows stay select-only. */
  ownedOrigin?: ChatOrigin;
  /** Always show execution and storage labels even when rows omit `chat_origin`. */
  showOriginLabels?: boolean;
  /** Shown on desktop when the local profile exists but its local vault is locked. */
  localChatsLocked?: boolean;
  onUnlockLocalChats?: () => void;
  onSelectConversationOrigin?: (conversationId: string, origin: ChatOrigin) => void;
  onClose?: () => void;
  onToggleCollapsed?: () => void;
  onOpenConnectors?: (trigger: HTMLButtonElement) => void;
  /** Puts the search field above the list instead of below it. */
  searchFirst?: boolean;
  /** Opens the Get the app prompt. Omitted inside the installed app. */
  onGetApp?: (trigger: HTMLButtonElement) => void;
  /** Whether the Get the app prompt is showing, for its control's state. */
  getAppOpen?: boolean;
  /** Feed-style background activity, kept separate from conversation search. */
  driveActivity?: ReactNode;
  /** Persistent head-orchestrator stream ("One") pinned above focused Chats. */
  pinnedOneConversationId?: string | null;
  oneStreamActive?: boolean;
  pendingOneActionCount?: number;
  onSelectOneStream?: () => void;
  onClearMainChat?: (conversationId: string) => void | Promise<void>;
  onCreateNew: () => void;
  onSelectConversation: (conversationId: string) => void;
  onRenameConversation: (conversationId: string, title: string) => Promise<void> | void;
  onCategorizeConversation?: (
    conversationId: string,
    category: string | null,
  ) => Promise<void> | void;
  onDeleteConversation: (conversationId: string) => Promise<void> | void;
};

export const STANDARD_CHAT_CATEGORIES = [
  "Personal",
  "Finance",
  "Connections",
  "Work",
] as const;

const FINANCE_CUES =
  /\b(?:plaid|bank|banks|account|accounts|cashflow|cash\s+flow|liabilit(?:y|ies)|portfolio|net\s+worth|investment|investments|stock|stocks|market|wallet|stripe|payout|payouts|tariff|pricing|receipt|receipts|tax|taxes|budget|spending|expense|expenses)\b/i;
const CONNECTIONS_CUES =
  /\b(?:connection|connections|circle|circles|shared\s+with\s+me|share\s+with|information\s+request|request\s+.*\bfrom\b|access\s+request|consent|grant|grants|trusted|people|invite)\b/i;
const WORK_CUES =
  /\b(?:gmail|email|emails|inbox|calendar|schedule|meeting|meetings|drive|document|documents|deck|slide|slides|project|projects|client|clients|advisory|brief|report|task|tasks|todo|mcp|slack|github|jira|notion)\b/i;

export function normalizeCategoryLabel(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\s+/g, " ").trim().slice(0, 32);
  return cleaned || null;
}

export function resolveConversationCategory(
  conversation: Pick<AgentChatConversation, "title" | "category">,
): string {
  const explicit = normalizeCategoryLabel(conversation.category);
  if (explicit) return explicit;
  const title = normalizeTitle(conversation.title || "");
  if (CONNECTIONS_CUES.test(title)) return "Connections";
  if (FINANCE_CUES.test(title)) return "Finance";
  if (WORK_CUES.test(title)) return "Work";
  return "Personal";
}

export function normalizeTitle(title: string | null | undefined): string {
  return (typeof title === "string" ? title : "").trim().replace(/\s+/g, " ");
}

export function isPinnedOneStreamConversation(
  conversation: Pick<AgentChatConversation, "title" | "is_main_chat">,
): boolean {
  return conversation?.is_main_chat === true;
}

/** A stale pin must not hide a readable thread or route a tap to a different Main. */
export function historyPinConflict(conversations: readonly AgentChatConversation[], pinnedId: string | null) {
  return conversations.some(row => row.id === pinnedId
    ? row.is_main_chat !== true
    : row.is_main_chat === true);
}

export function focusedHistory(conversations: readonly AgentChatConversation[], pinnedId: string | null, showsOne: boolean) {
  return showsOne ? conversations.filter(item => item.id !== pinnedId) : conversations;
}

export function historyCategories(conversations: readonly AgentChatConversation[]) {
  const counts = new Map<string, number>();
  for (const conversation of conversations) {
    const category = resolveConversationCategory(conversation);
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  const standard = new Set<string>(STANDARD_CHAT_CATEGORIES);
  const customNames = [...counts.keys()].filter(category => !standard.has(category)).sort((a, b) => a.localeCompare(b));
  const ordered = [...STANDARD_CHAT_CATEGORIES.filter(category => counts.has(category)), ...customNames];
  return { counts, ordered, customNames };
}

/** Strip raw markdown formatting from chat search excerpts and auto-generated titles. */
export function stripSearchExcerptMarkdown(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\((?:[^()\s]+|\([^()\s]*\))*\)/gu, "$1")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/\*\*([^*]+)\*\*/gu, "$1")
    .replace(/(^|[\s(])__([^_]+)__(?=$|[\s).,!?:;])/gu, "$1$2")
    .replace(/~~([^~]+)~~/gu, "$1")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?:;])/gu, "$1$2")
    .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,!?:;])/gu, "$1$2")
    .replace(/(^|\n)\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+)/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
}

function conversationLabel(conversation: AgentChatConversation): string {
  const title = stripSearchExcerptMarkdown(normalizeTitle(conversation.title));
  return title || "New chat";
}

export function displayConversationLabel(conversation: AgentChatConversation): string {
  const label = conversationLabel(conversation)
    .replace(/\bpkm\b/giu, "personal details")
    .replace(/\s+/g, " ")
    .trim();

  return label ? `${label.slice(0, 1).toUpperCase()}${label.slice(1)}` : "New chat";
}

export function conversationTimestamp(conversation: AgentChatConversation): number {
  // ADK session times are epoch seconds; `Date.parse` read them as NaN, so
  // every chat grouped as "Older" with no time beside it.
  const candidate =
    conversation.last_message_at ??
    conversation.updated_at ??
    conversation.created_at ??
    null;
  return parseChatTimestamp(candidate)?.getTime() ?? 0;
}

export function formatRelativeTime(timestamp: number): string {
  if (!timestamp) return "";
  const now = Date.now();
  const diffMs = now - timestamp;
  if (diffMs < 0) return "now";
  const diffSec = Math.floor(diffMs / 1000);
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays === 1) return "1d";
  if (diffDays < 7) return `${diffDays}d`;
  if (diffDays < 30) return `${Math.floor(diffDays / 7)}w`;
  const date = new Date(timestamp);
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function HistoryTime({ timestamp, subscribe }: {
  timestamp: number;
  subscribe: (listener: () => void) => () => void;
}) {
  const label = () => formatRelativeTime(timestamp);
  return useSyncExternalStore(subscribe, label, label);
}

type ConversationGroupKey = "today" | "yesterday" | "previous7" | "previous30" | "earlier";

export const GROUP_LABELS: Record<ConversationGroupKey, string> = {
  today: "Today",
  yesterday: "Yesterday",
  previous7: "Last 7 days",
  previous30: "Last 30 days",
  earlier: "Older",
};

export const GROUP_ORDER: ConversationGroupKey[] = [
  "today",
  "yesterday",
  "previous7",
  "previous30",
  "earlier",
];

export function conversationGroupKey(
  timestamp: number,
  now: number,
): ConversationGroupKey {
  if (!timestamp) return "earlier";
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const startOfTodayMs = startOfToday.getTime();
  if (timestamp >= startOfTodayMs) return "today";
  const yesterday = new Date(startOfToday);
  yesterday.setDate(yesterday.getDate() - 1);
  const startOfYesterdayMs = yesterday.getTime();
  if (timestamp >= startOfYesterdayMs) return "yesterday";
  const previous7 = new Date(startOfToday);
  previous7.setDate(previous7.getDate() - 7);
  if (timestamp >= previous7.getTime()) return "previous7";
  const previous30 = new Date(startOfToday);
  previous30.setDate(previous30.getDate() - 30);
  if (timestamp >= previous30.getTime()) return "previous30";
  return "earlier";
}

export function AgentHistorySidebar({
  conversations,
  totalFocusedCount = null,
  search,
  onSelectSearchResult,
  activeConversationId,
  loading = false,
  disabled = false,
  createNewDisabled = disabled,
  readOnly = false,
  actionPendingId,
  className,
  collapsed = false,
  drawerOpen = true,
  mode = "desktop",
  hideCloseButton = false,
  closeControl,
  surface = "one",
  ownedOrigin: requestedOwnedOrigin,
  showOriginLabels = false,
  localChatsLocked = false,
  onUnlockLocalChats,
  onSelectConversationOrigin,
  onClose,
  onToggleCollapsed,
  onOpenConnectors,
  searchFirst = false,
  onGetApp,
  getAppOpen = false,
  driveActivity,
  pinnedOneConversationId = null,
  oneStreamActive: requestedOneStreamActive = false,
  pendingOneActionCount = 0,
  onSelectOneStream,
  onClearMainChat,
  onCreateNew,
  onSelectConversation,
  onRenameConversation,
  onDeleteConversation,
}: AgentHistorySidebarProps) {
  const shortcutInteraction = useShortcutIconMotion();
  const isMobileMode = mode === "mobile";
  const ownedOrigin: ChatOrigin =
    requestedOwnedOrigin ?? (surface === "puppy" ? "puppy" : "cloud");
  const visibleConversations = useMemo(
    () =>
      filterVisibleUnifiedConversations(conversations, {
        isDesktop: isDesktopRuntime() || ownedOrigin === "local",
        fallbackSurface: surface,
      }),
    [conversations, ownedOrigin, surface],
  );
  const showPinnedOneStream = surface === "one" && Boolean(onSelectOneStream);
  const showPinnedPuppyStream = surface === "puppy";
  const pinConflict = useMemo(
    () => showPinnedOneStream && historyPinConflict(visibleConversations, pinnedOneConversationId),
    [visibleConversations, pinnedOneConversationId, showPinnedOneStream],
  );
  const oneStreamActive = requestedOneStreamActive && !pinConflict;
  const showUnifiedList =
    showOriginLabels ||
    Boolean(onSelectConversationOrigin) ||
    visibleConversations.some((row) => isChatOrigin(row.chat_origin));
  // Neutral on the unified list because each row carries its own labels.
  const listTitle = surface === "puppy" && !showUnifiedList ? "Puppy chats" : "Chats";
  const handleSelectPinnedPuppy = () => {
    const puppyRows = visibleConversations.filter(
      (row) => resolveChatOrigin(row, surface) === "puppy",
    );
    const targetId =
      activeConversationId && puppyRows.some((row) => row.id === activeConversationId)
        ? activeConversationId
        : puppyRows[0]?.id ?? null;
    if (targetId) {
      if (onSelectConversationOrigin) {
        onSelectConversationOrigin(targetId, "puppy");
      } else {
        onSelectConversation(targetId);
      }
    } else if (!createNewDisabled) {
      onCreateNew();
    }
    if (isMobileMode) {
      onClose?.();
    }
  };
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [submittingRename, setSubmittingRename] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const pendingRenameFocusRef = useRef(false);
  const submittingRenameRef = useRef(false);
  const cancelIntentRef = useRef(false);
  const renameReadyForBlurRef = useRef(false);
  const [deleteTarget, setDeleteTarget] = useState<AgentChatConversation | null>(null);
  const [clearMainTarget, setClearMainTarget] = useState<AgentChatConversation | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [localSearchQuery, setLocalSearchQuery] = useState("");

  const pinnedOneConversation = useMemo(
    () =>
      showPinnedOneStream && !pinConflict && pinnedOneConversationId
        ? conversations.find(
            (row) => row.id === pinnedOneConversationId && isPinnedOneStreamConversation(row),
          ) ?? null
        : null,
    [conversations, pinnedOneConversationId, showPinnedOneStream, pinConflict],
  );
  const canClearMainChat = Boolean(
    !disabled && pinnedOneConversation && onClearMainChat,
  );
  const clearMainAllowed = Boolean(
    clearMainTarget && canClearMainChat && pinnedOneConversation?.id === clearMainTarget.id,
  );

  useEffect(() => {
    if (!drawerOpen) {
      pendingRenameFocusRef.current = false;
      submittingRenameRef.current = false;
      cancelIntentRef.current = false;
      renameReadyForBlurRef.current = false;
      setOpenMenuId(null);
      setRenamingId(null);
      setRenameValue("");
      setSubmittingRename(false);
    }
  }, [drawerOpen]);

  useEffect(() => {
    if (!renamingId) return;
    const frame = window.requestAnimationFrame(() => {
      const input = renameInputRef.current;
      if (!input) return;
      input.focus();
      input.select();
      renameReadyForBlurRef.current = true;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [renamingId]);
  const searchQuery = search?.query ?? localSearchQuery;
  const setSearchQuery = search?.setQuery ?? setLocalSearchQuery;
  const searchingMessages = !!search && !!searchQuery.trim();

  const trimmedQuery = searchQuery.trim().toLowerCase();

  const chatConversations = useMemo(
    () => focusedHistory(visibleConversations, pinnedOneConversationId, showPinnedOneStream && !pinConflict),
    [visibleConversations, pinnedOneConversationId, showPinnedOneStream, pinConflict],
  );

  const filteredConversations = useMemo(() => {
    if (searchingMessages || !trimmedQuery) return chatConversations;
    return chatConversations.filter((conversation) =>
      displayConversationLabel(conversation).toLowerCase().includes(trimmedQuery),
    );
  }, [chatConversations, searchingMessages, trimmedQuery]);

  const groupedConversations = useMemo(() => {
    const now = Date.now();
    const sorted = [...filteredConversations].sort(
      (a, b) => conversationTimestamp(b) - conversationTimestamp(a),
    );
    const buckets = new Map<ConversationGroupKey, AgentChatConversation[]>();
    for (const conversation of sorted) {
      const key = conversationGroupKey(conversationTimestamp(conversation), now);
      const bucket = buckets.get(key);
      if (bucket) {
        bucket.push(conversation);
      } else {
        buckets.set(key, [conversation]);
      }
    }
    return GROUP_ORDER.filter((key) => buckets.has(key)).map((key) => ({
      key,
      label: GROUP_LABELS[key],
      items: buckets.get(key) as AgentChatConversation[],
    }));
  }, [filteredConversations]);

  const canEdit = useCallback(
    (row: AgentChatConversation) => {
      if (readOnly) return false;
      const rowOrigin = resolveChatOrigin(row, surface);
      if (rowOrigin !== ownedOrigin) return false;
      return (
        ownedOrigin !== "cloud" ||
        (row.is_main_chat === false && row.id !== pinnedOneConversationId)
      );
    },
    [ownedOrigin, readOnly, surface, pinnedOneConversationId],
  );
  const stillEditable = (id: string) => !disabled && chatConversations.some(row => row.id === id && canEdit(row));
  const deleteAllowed = !!deleteTarget && stillEditable(deleteTarget.id);
  const renameTarget = renamingId && !disabled
    ? chatConversations.find(row => row.id === renamingId && canEdit(row))
    : undefined;
  const renameAllowed = !!renameTarget;
  const nextTitle = normalizeTitle(renameValue);
  const renameChanged = !!renameTarget && !!nextTitle &&
    nextTitle !== displayConversationLabel(renameTarget) &&
    nextTitle !== normalizeTitle(renameTarget.title);

  // Retained drawers must not revive a stale edit when access returns.
  useEffect(() => {
    if (deleteTarget && !deleteAllowed) setDeleteTarget(null);
    if (clearMainTarget && !clearMainAllowed) setClearMainTarget(null);
    if (renamingId && !renameAllowed) {
      pendingRenameFocusRef.current = false;
      submittingRenameRef.current = false;
      cancelIntentRef.current = false;
      renameReadyForBlurRef.current = false;
      setRenamingId(null);
      setRenameValue("");
      setSubmittingRename(false);
    }
  }, [deleteTarget, deleteAllowed, clearMainTarget, clearMainAllowed, renamingId, renameAllowed]);

  const startRename = useCallback(
    (conversation: AgentChatConversation, options?: { fromMenu?: boolean }) => {
      const fromMenu = Boolean(options?.fromMenu);
      pendingRenameFocusRef.current = fromMenu;
      cancelIntentRef.current = false;
      submittingRenameRef.current = false;
      renameReadyForBlurRef.current = !fromMenu;
      setSubmittingRename(false);
      setOpenMenuId(null);
      setRenamingId(conversation.id);
      setRenameValue(
        isUntitledConversationTitle(conversation.title) ? "" : displayConversationLabel(conversation),
      );
    },
    [],
  );

  const cancelRename = useCallback(() => {
    pendingRenameFocusRef.current = false;
    cancelIntentRef.current = false;
    submittingRenameRef.current = false;
    renameReadyForBlurRef.current = false;
    setSubmittingRename(false);
    setRenamingId(null);
    setRenameValue("");
  }, []);

  const commitRename = async () => {
    if (!renamingId || !renameChanged || submittingRenameRef.current) return;
    const targetId = renamingId;
    const targetTitle = nextTitle;
    submittingRenameRef.current = true;
    setSubmittingRename(true);
    try {
      await onRenameConversation(targetId, targetTitle);
      setRenamingId((current) => (current === targetId ? null : current));
      setRenameValue((current) => (normalizeTitle(current) === targetTitle ? "" : current));
    } catch {
      // The owning workspace reports the error. Preserve the editor and its
      // typed value so a transient failure can be retried without retyping.
    } finally {
      submittingRenameRef.current = false;
      setSubmittingRename(false);
    }
  };

  const submitRename = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await commitRename();
  };

  const confirmDelete = () => {
    if (!deleteTarget || !deleteAllowed) return;
    const targetId = deleteTarget.id;
    setDeleteTarget(null);
    void Promise.resolve(onDeleteConversation(targetId)).catch(() => undefined);
  };

  const confirmClearMainChat = () => {
    if (!clearMainTarget || !clearMainAllowed || !onClearMainChat) return;
    const targetId = clearMainTarget.id;
    setClearMainTarget(null);
    void Promise.resolve(onClearMainChat(targetId)).catch(() => undefined);
  };

  const renderPinnedOneActions = (mobileStyle: boolean) => {
    if (!canClearMainChat || !pinnedOneConversation) return null;
    const menuKey = `pinned-main:${pinnedOneConversation.id}`;
    const pending = actionPendingId === pinnedOneConversation.id;
    return (
      <DropdownMenu
        open={openMenuId === menuKey}
        onOpenChange={(open) => setOpenMenuId(open ? menuKey : null)}
      >
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-testid="agent-history-pinned-one-menu"
            className={cn(
              "group/row-actions relative shrink-0 rounded-[8px] bg-transparent p-0 text-foreground/65 shadow-none hover:opacity-100 focus-visible:border-transparent focus-visible:opacity-100 focus-visible:ring-0 data-[state=open]:bg-transparent",
              mobileStyle
                ? "flex h-11 w-10 items-center justify-center pr-1"
                : "flex h-9 w-8 items-center justify-center pr-1",
            )}
            disabled={disabled || pending}
            onClick={(event) => event.stopPropagation()}
            aria-label="Open actions for Main chat"
          >
            <span
              data-agent-history-row-action-pill
              className={cn(
                "grid place-items-center rounded-[8px] transition-colors motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:group-hover/row-actions:bg-foreground/[0.08] [@media(hover:hover)_and_(pointer:fine)]:group-hover/row-actions:text-foreground group-focus-visible/row-actions:ring-2 group-focus-visible/row-actions:ring-[color:var(--app-accent)]/50 group-data-[state=open]/row-actions:bg-foreground/[0.10] group-data-[state=open]/row-actions:text-foreground",
                mobileStyle ? "size-8" : "size-7",
              )}
            >
              <MoreHorizontal className="size-4" weight="bold" aria-hidden="true" />
            </span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          data-one-chat-surface
          data-app-pane-material={mobileStyle ? "profile" : undefined}
          side={mobileStyle ? "bottom" : "right"}
          align={mobileStyle ? "end" : "start"}
          sideOffset={mobileStyle ? 6 : 10}
          alignOffset={mobileStyle ? 0 : -6}
          collisionPadding={12}
          className="flex w-max min-w-[9.5rem] max-w-[calc(100vw-24px)] flex-col gap-0.5 rounded-[17px] border border-[color:var(--app-glass-border)] bg-[color:var(--one-chat-menu,var(--popover))] p-1.5 text-foreground shadow-[0_12px_32px_-10px_rgba(0,0,0,0.22),0_2px_8px_rgba(0,0,0,0.06)] dark:shadow-[0_12px_32px_-8px_rgba(0,0,0,0.7),0_2px_8px_rgba(0,0,0,0.4)]"
        >
          <DropdownMenuItem
            variant="destructive"
            data-testid="agent-history-clear-main-chat"
            className="flex h-11 w-full cursor-pointer items-center gap-3 rounded-[11px] px-3 py-0 text-one-label leading-none data-[variant=destructive]:*:[svg]:!text-inherit focus:!bg-[color:var(--one-chat-row-active)] [&_svg]:!size-[18px] [&_svg]:shrink-0"
            onSelect={() => {
              setOpenMenuId(null);
              setClearMainTarget(pinnedOneConversation);
            }}
          >
            <Trash2 inheritColor aria-hidden="true" />
            <span>Clear chat</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  };

  // One clock per visible list. Only labels whose text changes render again.
  const timeListeners = useRef(new Set<() => void>());
  const subscribeTime = useCallback((listener: () => void) => {
    timeListeners.current.add(listener);
    return () => { timeListeners.current.delete(listener); };
  }, []);
  useEffect(() => {
    if (searchingMessages || (isMobileMode ? !drawerOpen : collapsed)) return;
    let cancel: (() => void) | undefined;
    let timer: number;
    function refresh() {
      if (isMotionActive()) {
        cancel = afterMotion(refresh);
        return;
      }
      timeListeners.current.forEach(update => update());
      timer = window.setTimeout(refresh, 60_000);
    }
    timer = window.setTimeout(refresh, 0);
    return () => {
      cancel?.();
      window.clearTimeout(timer);
    };
  }, [collapsed, drawerOpen, isMobileMode, searchingMessages]);

  // Opening replaces the workspace callbacks. Keep the painted list and dispatch
  // its events through the latest committed handlers.
  const rowActions = useRef({ onSelectConversation, onSelectConversationOrigin, submitRename, commitRename });
  useLayoutEffect(() => {
    rowActions.current = { onSelectConversation, onSelectConversationOrigin, submitRename, commitRename };
  });

  const renderConversationItem = useCallback((conversation: AgentChatConversation) => {
    const title = displayConversationLabel(conversation);
    const rowOrigin = resolveChatOrigin(conversation, surface);
    const rowKey = conversation.chat_origin ? `${rowOrigin}:${conversation.id}` : conversation.id;
    const originMeta = showOriginLabels ? getChatOriginMeta(rowOrigin) : null;
    const active =
      conversation.id === activeConversationId &&
      (!conversation.chat_origin || rowOrigin === ownedOrigin);
    const pending = actionPendingId === conversation.id && rowOrigin === ownedOrigin;
    const isRenaming = renameAllowed && renamingId === conversation.id && rowOrigin === ownedOrigin;
    const timestamp = conversationTimestamp(conversation);
    const selectRow = () => {
      if (rowActions.current.onSelectConversationOrigin) {
        rowActions.current.onSelectConversationOrigin(conversation.id, rowOrigin);
        return;
      }
      rowActions.current.onSelectConversation(conversation.id);
    };

    if (collapsed && !isMobileMode) {
      return (
        <div
          key={rowKey}
          role="listitem"
          className="relative flex justify-center py-0.5"
        >
          <button
            type="button"
            className={cn(
              "relative grid h-9 w-9 place-items-center rounded-xl transition-[transform,opacity] motion-reduce:transition-none outline-none focus-visible:ring-2 focus-visible:ring-primary/60",
              active
                ? "bg-[color:var(--app-accent)] text-white shadow-sm"
                : "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground dark:hover:bg-white/[0.08]"
            )}
            onClick={selectRow}
            disabled={disabled || pending}
            aria-current={active ? "page" : undefined}
            title={title}
          >
            <MessageSquare className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      );
    }

    return (
      <div
        key={rowKey}
        data-agent-history-row
        data-chat-origin={originMeta ? rowOrigin : undefined}
        data-state={active ? "active" : undefined}
        role="listitem"
        className={cn(
          "group relative rounded-[12px] transition-colors motion-reduce:transition-none",
          isMobileMode
            ? active
              ? "text-foreground"
              : "text-foreground/85 hover:text-foreground"
            : active
              ? "bg-[color:var(--one-chat-row-active)] text-foreground"
              : "text-foreground/80 hover:bg-[color:var(--one-chat-row-hover)] hover:text-foreground",
        )}
      >
        {isRenaming ? (
          <form
            onSubmit={(event) => rowActions.current.submitRename(event)}
            onBlur={(event) => {
              if (cancelIntentRef.current) {
                cancelIntentRef.current = false;
                return;
              }
              if (!renameReadyForBlurRef.current || pending || submittingRenameRef.current) return;
              const nextFocused = event.relatedTarget as Node | null;
              if (nextFocused && event.currentTarget.contains(nextFocused)) return;
              if (renameChanged) {
                void rowActions.current.commitRename();
              } else {
                cancelRename();
              }
            }}
            className="flex items-center gap-1 rounded-[12px] bg-[color:var(--one-chat-raised)] p-1 ring-1 ring-[color:var(--one-chat-divider)]"
          >
            <Input
              ref={renameInputRef}
              value={renameValue}
              onChange={(event) => {
                renameReadyForBlurRef.current = true;
                setRenameValue(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  cancelRename();
                }
              }}
              placeholder="Chat name"
              className={cn("h-7 min-w-0 flex-1 border-0 bg-transparent px-2 text-one-body font-normal text-foreground focus-visible:ring-0", isMobileMode && "h-11")}
              maxLength={160}
              autoFocus
              disabled={pending || submittingRename}
              aria-label="Rename chat"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
            />
            <Button
              type="submit"
              variant="ghost"
              size="icon-xs"
              className={isMobileMode ? "h-11 w-11 rounded-[8px] text-[color:var(--app-accent)] hover:bg-[color:var(--one-chat-field)]" : "h-7 w-7 rounded-[8px] text-emerald-600 hover:bg-emerald-500/10 hover:text-emerald-500 dark:text-emerald-400"}
              disabled={pending || submittingRename || !renameChanged}
              onPointerDown={(event) => event.preventDefault()}
              onMouseDown={(event) => event.preventDefault()}
              aria-label="Save chat name"
            >
              {submittingRename ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className={cn("h-7 w-7 rounded-[8px] text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground", isMobileMode && "h-11 w-11")}
              onPointerDown={(event) => {
                cancelIntentRef.current = true;
                event.preventDefault();
              }}
              onMouseDown={(event) => {
                cancelIntentRef.current = true;
                event.preventDefault();
              }}
              onClick={cancelRename}
              disabled={pending || submittingRename}
              aria-label="Cancel rename"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </form>
        ) : (
          // Age follows the title in its text flow, not a second trailing
          // column. Only the action target reserves space at the row edge.
          <div className="relative flex min-w-0 items-center">
            <button
              type="button"
              className={cn(
                "block min-w-0 flex-1 rounded-[12px] pl-3 pr-1 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60",
                isMobileMode && "relative isolate overflow-hidden",
                isMobileMode ? "min-h-11 py-2" : "min-h-9 py-2",
                active ? "font-medium text-foreground" : "font-normal text-foreground/85 group-hover:text-foreground"
              )}
              onClick={selectRow}
              onDoubleClick={() => {
                if (!disabled && !pending && canEdit(conversation)) {
                  startRename(conversation);
                }
              }}
              disabled={disabled || pending}
              aria-current={active ? "page" : undefined}
              title={title}
            >
              <span data-agent-history-row-title className="min-w-0 whitespace-normal break-words text-one-label">
                {title}
              </span>
              {timestamp ? (
                <time
                  data-agent-history-row-description
                  dateTime={new Date(timestamp).toISOString()}
                  className={cn(
                    "ml-2 inline-block whitespace-nowrap text-one-caption tabular-nums font-normal text-[color:var(--one-chat-meta)]/85",
                    // Opacity preserves inline geometry on hover and focus.
                    !isMobileMode &&
                      "opacity-0 transition-opacity motion-reduce:transition-none group-hover:opacity-100 group-focus-within:opacity-100 agent-history-reveal",
                  )}
                >
                  <HistoryTime timestamp={timestamp} subscribe={subscribeTime} />
                </time>
              ) : null}
              {originMeta ? (
                <span
                  data-agent-history-row-origin={originMeta.origin}
                  className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-one-caption font-normal text-[color:var(--one-chat-meta)]"
                >
                  <span>{originMeta.executionLabel}</span>
                  <span>{originMeta.storageLabel}</span>
                </span>
              ) : null}
              {isMobileMode ? <MaterialRipple variant="none" effect="fade" disabled={disabled || pending} disableHover className="z-10" /> : null}
            </button>

            <div
              className={cn(
                isMobileMode
                  ? "w-11 shrink-0 transition-opacity motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:opacity-35 [@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-focus-within:opacity-100 agent-history-reveal"
                  : "w-8 shrink-0",
                // Touch keeps it visible; desktop reveals it with the time,
                // on hover or keyboard focus (focusing the row shows it before
                // Tab reaches it), and holds it while the menu is open.
                !isMobileMode && !pending &&
                  "opacity-0 transition-opacity motion-reduce:transition-none group-hover:opacity-100 group-focus-within:opacity-100 agent-history-reveal",
              )}
            >
              {!canEdit(conversation) ? null : pending ? (
                <span role="status" aria-label={`Deleting ${title}`} className={cn("flex items-center justify-end text-muted-foreground", isMobileMode ? "h-11 w-11 pr-1.5" : "h-9 w-8 pr-1")}>
                  {/* The same box as the three dot button, so nothing moves when it turns into a spinner. */}
                  <span data-agent-history-row-action-pill className={cn("grid place-items-center", isMobileMode ? "size-8" : "size-7")}>
                    <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                  </span>
                </span>
              ) : <DropdownMenu
                open={openMenuId === conversation.id}
                onOpenChange={(nextOpen) =>
                  setOpenMenuId(nextOpen ? conversation.id : (current) => (current === conversation.id ? null : current))
                }
              >
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="bare"
                    size="icon-xs"
                    showRipple={false}
                    className={cn(
                      "group/row-actions relative rounded-[8px] bg-transparent p-0 text-foreground/65 shadow-none hover:opacity-100 focus-visible:border-transparent focus-visible:opacity-100 focus-visible:ring-0 data-[state=open]:bg-transparent",
                      isMobileMode ? "flex h-11 w-11 items-center justify-end pr-1.5" : "flex h-9 w-8 items-center justify-end pr-1 after:absolute after:-inset-1 after:content-['']",
                    )}
                    disabled={disabled || pending}
                    onClick={(event) => event.stopPropagation()}
                    aria-label={`Open actions for ${title}`}
                  >
                    <span
                      data-agent-history-row-action-pill
                      className={cn(
                        "grid place-items-center rounded-[8px] transition-colors motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:group-hover/row-actions:bg-foreground/[0.08] [@media(hover:hover)_and_(pointer:fine)]:group-hover/row-actions:text-foreground group-focus-visible/row-actions:ring-2 group-focus-visible/row-actions:ring-[color:var(--app-accent)]/50 group-data-[state=open]/row-actions:bg-foreground/[0.10] group-data-[state=open]/row-actions:text-foreground",
                        isMobileMode ? "size-8" : "size-7",
                      )}
                    >
                      <MoreHorizontal className="size-4" weight="bold" aria-hidden="true" />
                    </span>
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  data-one-chat-surface
                  data-app-pane-material={isMobileMode ? "profile" : undefined}
                  onCloseAutoFocus={(event) => {
                    if (pendingRenameFocusRef.current) {
                      event.preventDefault();
                      pendingRenameFocusRef.current = false;
                    }
                  }}
                  // Beside the row on desktop, as in the reference; in the
                  // phone drawer there is no room to the right, so below it.
                  side={isMobileMode ? "bottom" : "right"}
                  align={isMobileMode ? "end" : "start"}
                  sideOffset={isMobileMode ? 6 : 10}
                  alignOffset={isMobileMode ? 0 : -6}
                  collisionPadding={12}
                  // Drawer menus share Profile's material even through a portal.
                  className="flex w-max min-w-[9.5rem] max-w-[calc(100vw-24px)] flex-col gap-0.5 rounded-[17px] border border-[color:var(--app-glass-border)] bg-[color:var(--one-chat-menu,var(--popover))] p-1.5 text-foreground shadow-[0_12px_32px_-10px_rgba(0,0,0,0.22),0_2px_8px_rgba(0,0,0,0.06)] dark:shadow-[0_12px_32px_-8px_rgba(0,0,0,0.7),0_2px_8px_rgba(0,0,0,0.4)]"
                >
                  {/* Concentric 11px inner radius inside 17px card with 6px padding; symmetric vertical centering keeps icon and text centered inside the hover pill. */}
                  <DropdownMenuItem
                    className="flex h-11 w-full cursor-pointer items-center gap-3 rounded-[11px] px-3 py-0 text-one-label leading-none focus:!bg-[color:var(--one-chat-row-active)] focus:!text-foreground [&_svg]:!size-[18px] [&_svg]:shrink-0"
                    onSelect={() => startRename(conversation, { fromMenu: true })}
                  >
                    <Pencil aria-hidden="true" />
                    <span>Rename</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    variant="destructive"
                    // Inherit the row color even when it transitions on focus.
                    className="flex h-11 w-full cursor-pointer items-center gap-3 rounded-[11px] px-3 py-0 text-one-label leading-none data-[variant=destructive]:*:[svg]:!text-inherit focus:!bg-[color:var(--one-chat-row-active)] [&_svg]:!size-[18px] [&_svg]:shrink-0"
                    onSelect={() => setDeleteTarget(conversation)}
                  >
                    <Trash2 inheritColor aria-hidden="true" />
                    <span>Delete</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>}
            </div>
          </div>
        )}
      </div>
    );
  }, [
    activeConversationId, actionPendingId, renameAllowed, renamingId, renameValue, renameChanged,
    submittingRename, collapsed, isMobileMode, disabled, canEdit, cancelRename, startRename, openMenuId,
    subscribeTime, ownedOrigin, showOriginLabels, surface,
  ]);

  const railMode = collapsed && !isMobileMode;
  const conversationList = useMemo(() => {
    if (searchingMessages) return null;
    if (railMode) {
      return (
        <div className="space-y-1" role="list" aria-label="Conversation history">
          {filteredConversations.map(renderConversationItem)}
        </div>
      );
    }
    return (
      <div className="space-y-3">
        {groupedConversations.map((group) => (
          <div key={group.key}>
            <div
              data-agent-history-section-label
              className="px-3 pb-1 pt-1.5 font-normal text-one-caption text-[color:var(--one-chat-meta)]"
            >
              {group.label}
            </div>
            <div className="space-y-px" role="list" aria-label={`${group.label} conversations`}>
              {group.items.map(renderConversationItem)}
            </div>
          </div>
        ))}
      </div>
    );
  }, [searchingMessages, railMode, filteredConversations, groupedConversations, renderConversationItem]);

  const searchField = (
    <div className="relative min-w-0 flex-1">
      <Search
        className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[color:var(--one-chat-meta)]"
        aria-hidden="true"
      />
      <Input
        type="search"
        value={searchQuery}
        onChange={(event) => setSearchQuery(event.target.value)}
        maxLength={128}
        disabled={disabled}
        onKeyDown={(event) => { if (event.key === "Escape" && searchQuery) { event.stopPropagation(); setSearchQuery(""); } }}
        // Short, as in the reference: "Search chats" was cut to "Search ch"
        // in the narrower column. The accessible name keeps the full phrase.
        placeholder="Search"
        aria-label="Search chats"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint="search"
        className={cn(
          "rounded-full border border-[color:var(--one-chat-search-border)] bg-[color:var(--one-chat-search-bg)] pl-9 pr-9 text-foreground shadow-none placeholder:text-[color:var(--one-chat-meta)] focus-visible:border-[color:var(--app-accent)]/50 focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/25 [&::-webkit-search-cancel-button]:appearance-none",
          isMobileMode ? "h-11 text-[length:var(--one-type-input-mobile-floor)]" : "h-9 text-one-body",
        )}
      />
      <SearchClearButton
        visible={searchQuery.length > 0}
        label="Clear chat search"
        onClear={() => setSearchQuery("")}
      />
    </div>
  );
  const searchControls = railMode ? null : (
    <div
      data-agent-history-search-controls
      className={cn(
        "flex shrink-0 items-center gap-2 pt-3",
        !searchFirst && "border-t border-[color:var(--one-chat-divider)]",
        isMobileMode
          ? "px-[var(--page-inline-gutter-standard)] pb-3"
          : "px-4 pb-[max(0.75rem,calc(env(safe-area-inset-bottom)+0.5rem))]",
      )}
    >
      {searchField}
      <Button type="button" variant="ghost" size="icon" data-chat-new-button
        className="size-11 shrink-0 rounded-full text-muted-foreground hover:bg-[color:var(--one-chat-row-hover)] hover:text-foreground"
        onClick={onCreateNew} disabled={createNewDisabled} aria-label="Create new chat" title="New chat">
        <Pencil className="size-[19px]" aria-hidden="true" />
      </Button>
    </div>
  );
  // Quiet list rows, as in the reference: no pill outline or glass, only a
  // hover fill. The shared control keeps its focus ring and ripple.
  const footerButtonClassName = cn(
    "h-auto min-h-11 w-full rounded-[12px] border-transparent bg-transparent text-one-label font-medium text-foreground shadow-none [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[color:var(--one-chat-row-hover)]",
    railMode ? "justify-center px-0 sm:px-0" : "justify-start gap-3 px-3 sm:gap-3 sm:px-3",
  );

  const visibleChatCount = Math.max(
    chatConversations.length,
    typeof totalFocusedCount === "number" && Number.isFinite(totalFocusedCount)
      ? Math.max(0, Math.trunc(totalFocusedCount))
      : chatConversations.length,
  );
  const showFocusedCountBadge = !searchingMessages && visibleChatCount > 0;

  return (
    <>
      <aside
        data-one-chat-surface
        className={cn(
          "flex min-h-0 shrink-0 flex-col overflow-hidden text-foreground",
          // The modal drawer's outer frame owns its inset and material.
          // The persistent desktop column keeps the workspace surface.
          isMobileMode
            ? "h-full w-full flex-1 bg-[color:var(--one-chat-sidebar)]"
            : "border-r border-[color:var(--one-chat-divider)] bg-[color:var(--one-chat-sidebar)]",
          !isMobileMode && (railMode ? "w-16" : "w-60"),
          className
        )}
        aria-label="Agent chat history"
        data-collapsed={collapsed ? "true" : "false"}
        data-agent-history-sidebar={isMobileMode ? "drawer" : "persistent"}
      >
        {isMobileMode ? (
          <div data-stationary-panel-chrome data-agent-history-header data-agent-history-header-layout="aligned" className="flex min-h-[var(--agent-chat-header-row-height)] shrink-0 items-center gap-3 px-[var(--agent-chat-header-inline-gutter)]">
              {onClose && !hideCloseButton ? (
                <span data-agent-history-close>{closeControl ?? <ShellActionSurface
                  variant="icon" className="size-11 !border-0 !bg-transparent !shadow-none text-foreground" onClick={onClose}
                  aria-label="Close chat history" title="Close chat history"
                ><span aria-hidden="true" className="pointer-events-none flex size-9 items-center justify-center rounded-full border border-[color:var(--app-glass-border)] bg-[color:var(--profile-pane-surface-soft,var(--app-glass-surface))]"><AnimatedMenuCrossIcon isOpen /></span></ShellActionSurface>}</span>
              ) : null}
              <div className="flex min-w-0 flex-wrap items-center gap-x-2">
                <h2 data-agent-history-title className="min-w-0 whitespace-normal break-words text-one-title font-semibold text-foreground">
                  {listTitle}
                </h2>
                {!showPinnedOneStream && showFocusedCountBadge ? (
                  <span
                    data-testid="agent-history-chat-count"
                    className="shrink-0 whitespace-nowrap rounded-full bg-[color:var(--one-chat-field)] px-1.5 py-0.5 text-one-action font-medium tabular-nums text-[color:var(--one-chat-meta)]"
                  >
                    {visibleChatCount}
                  </span>
                ) : null}
              </div>
          </div>
        ) : null}
        <SidePanelMotionBody>
        {isMobileMode ? (
          <>
            {showPinnedOneStream ? (
              <div data-agent-history-controls className="relative z-10 shrink-0 border-b border-[color:var(--profile-pane-hair)] bg-transparent px-[var(--page-inline-gutter-standard)] pb-3 pt-1">
                <div
                  data-agent-history-pinned-row
                  data-state={oneStreamActive ? "active" : undefined}
                  className={cn(
                    "group/one relative flex min-h-11 w-full min-w-0 items-center rounded-[14px] border transition-[background-color,border-color,box-shadow] motion-reduce:transition-none",
                    oneStreamActive
                      ? "border-black/[0.08] bg-white shadow-[0_2px_8px_-2px_rgba(0,0,0,0.07),0_0_0_0.5px_rgba(0,0,0,0.03),inset_0_1px_0_rgba(255,255,255,0.9)] dark:border-white/[0.12] dark:bg-white/[0.10] dark:shadow-[0_2px_10px_-2px_rgba(0,0,0,0.45),inset_0_0.5px_0_rgba(255,255,255,0.16)]"
                      : "border-black/[0.05] bg-black/[0.025] hover:border-black/[0.09] hover:bg-black/[0.045] dark:border-white/[0.07] dark:bg-white/[0.04] dark:hover:border-white/[0.12] dark:hover:bg-white/[0.07]",
                  )}
                >
                  <button
                    type="button"
                    data-testid="agent-history-pinned-one"
                    data-state={oneStreamActive ? "active" : undefined}
                    className="relative isolate flex min-h-11 min-w-0 flex-1 items-center justify-between gap-3 overflow-hidden rounded-[13px] py-2 pl-3.5 pr-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60"
                    onClick={() => onSelectOneStream?.()}
                    disabled={disabled || pinConflict}
                    aria-current={oneStreamActive ? "page" : undefined}
                    aria-label={pendingOneActionCount > 0 ? `One (${pendingOneActionCount} waiting)` : "One"}
                  >
                    <HusshOneLockup variant="drawer" active={oneStreamActive} className="relative z-10" />
                    <span className="relative z-10 flex shrink-0 items-center gap-2">
                      <span className="text-one-caption font-normal text-[color:var(--one-chat-meta)]">
                        Main chat
                      </span>
                      {pendingOneActionCount > 0 ? (
                        <span
                          data-testid="agent-history-pinned-one-badge"
                          className="shrink-0 rounded-full bg-[color:var(--app-accent)] px-2 py-0.5 text-one-action font-semibold tabular-nums text-white"
                        >
                          {pendingOneActionCount}
                        </span>
                      ) : oneStreamActive ? (
                        <span
                          aria-hidden="true"
                          className="size-1.5 rounded-full bg-[color:var(--app-accent)]"
                        />
                      ) : null}
                    </span>
                    <MaterialRipple variant="none" effect="glass" disableHover />
                  </button>
                  {renderPinnedOneActions(true)}
                </div>
                {showFocusedCountBadge ? (
                  <div className="mt-2.5 flex items-center justify-between px-1 text-one-caption font-medium text-[color:var(--one-chat-meta)]">
                    <span>Other chats</span>
                    <span
                      data-testid="agent-history-chat-count"
                      className="shrink-0 whitespace-nowrap rounded-full bg-[color:var(--one-chat-field)] px-1.5 py-0.5 text-one-action font-medium tabular-nums text-[color:var(--one-chat-meta)]"
                    >
                      {visibleChatCount}
                    </span>
                  </div>
                ) : null}
              </div>
            ) : showPinnedPuppyStream ? (
              <div data-agent-history-controls className="relative z-10 shrink-0 border-b border-[color:var(--profile-pane-hair)] bg-transparent px-[var(--page-inline-gutter-standard)] pb-3 pt-1">
                <div
                  data-agent-history-pinned-puppy-row
                  data-state="active"
                  className="group/puppy relative flex min-h-11 w-full min-w-0 items-center rounded-[14px] border border-black/[0.08] bg-white shadow-[0_2px_8px_-2px_rgba(0,0,0,0.07),0_0_0_0.5px_rgba(0,0,0,0.03),inset_0_1px_0_rgba(255,255,255,0.9)] transition-[background-color,border-color,box-shadow] motion-reduce:transition-none dark:border-white/[0.12] dark:bg-white/[0.10] dark:shadow-[0_2px_10px_-2px_rgba(0,0,0,0.45),inset_0_0.5px_0_rgba(255,255,255,0.16)]"
                >
                  <button
                    type="button"
                    data-testid="agent-history-pinned-puppy"
                    data-state="active"
                    className="relative isolate flex min-h-11 min-w-0 flex-1 items-center justify-between gap-3 overflow-hidden rounded-[13px] py-2 pl-3.5 pr-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60"
                    onClick={handleSelectPinnedPuppy}
                    disabled={disabled}
                    aria-label="Puppy One (On-device)"
                  >
                    <HusshOneLockup label="Puppy One" variant="drawer" active className="relative z-10" />
                    <span className="relative z-10 flex shrink-0 items-center gap-1.5 rounded-full border border-black/[0.06] bg-black/[0.035] px-2.5 py-0.5 text-one-action font-medium text-[color:var(--one-chat-meta)] dark:border-white/[0.10] dark:bg-white/[0.07]">
                      <Laptop className="size-3 shrink-0 text-[color:var(--app-accent)]" aria-hidden="true" />
                      <span>On-device</span>
                    </span>
                    <MaterialRipple variant="none" effect="glass" disableHover />
                  </button>
                </div>
                {!showUnifiedList ? (
                  <p
                    data-testid="agent-history-puppy-subtitle"
                    className="mt-2 px-0.5 text-one-caption text-muted-foreground"
                  >
                    Chats stay on your device.
                  </p>
                ) : null}
              </div>
            ) : null}

          </>
        ) : railMode ? (
          <div className="flex w-full flex-col items-center gap-2 p-3">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-9 w-9 rounded-xl text-muted-foreground hover:bg-[color:var(--one-chat-row-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60"
              onClick={onToggleCollapsed}
              aria-label="Expand chat history"
              title="Expand chat history"
            >
              <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
            </Button>
            {showPinnedOneStream ? (
              <button
                type="button"
                data-testid="agent-history-pinned-one"
                data-state={oneStreamActive ? "active" : undefined}
                className={cn(
                  "relative isolate grid h-10 w-10 place-items-center overflow-hidden rounded-[12px] border transition-[background-color,border-color,box-shadow] motion-reduce:transition-none outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60",
                  oneStreamActive
                    ? "border-black/[0.08] bg-white text-[color:var(--app-accent)] shadow-[0_2px_6px_rgba(0,0,0,0.06)] dark:border-white/[0.14] dark:bg-white/[0.12]"
                    : "border-black/[0.05] bg-black/[0.03] text-foreground/80 hover:bg-black/[0.06] hover:text-foreground dark:border-white/[0.08] dark:bg-white/[0.05]",
                )}
                onClick={() => onSelectOneStream?.()}
                disabled={disabled || pinConflict}
                aria-current={oneStreamActive ? "page" : undefined}
                aria-label="Open One"
                title="One"
              >
                <HusshOneLockup variant="rail" active={oneStreamActive} />
                {pendingOneActionCount > 0 ? (
                  <span className="absolute right-1 top-1 size-2 rounded-full bg-[color:var(--app-accent)]" aria-hidden="true" />
                ) : null}
                <MaterialRipple variant="none" effect="glass" disableHover />
              </button>
            ) : showPinnedPuppyStream ? (
              <button
                type="button"
                data-testid="agent-history-pinned-puppy"
                data-state="active"
                className="relative isolate grid h-10 w-10 place-items-center overflow-hidden rounded-[12px] border border-black/[0.08] bg-white text-[color:var(--app-accent)] shadow-[0_2px_6px_rgba(0,0,0,0.06)] transition-[background-color,border-color,box-shadow] motion-reduce:transition-none outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60 dark:border-white/[0.14] dark:bg-white/[0.12]"
                onClick={handleSelectPinnedPuppy}
                disabled={disabled}
                aria-label="Puppy One (On-device)"
                title="Puppy One"
              >
                <Laptop className="size-4" aria-hidden="true" />
                <MaterialRipple variant="none" effect="glass" disableHover />
              </button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              data-chat-new-button
              className="h-11 w-11 rounded-xl text-muted-foreground hover:bg-[color:var(--one-chat-row-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60"
              onClick={onCreateNew}
              disabled={createNewDisabled}
              aria-label="Create new chat"
              title="New chat"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
        ) : (
          <>
            {showPinnedOneStream ? (
              <div className="shrink-0 px-2.5 pb-2 pt-[calc(var(--agent-chat-header-safe-top,0px)+0.75rem)]">
                <div
                  data-agent-history-pinned-row
                  data-state={oneStreamActive ? "active" : undefined}
                  className={cn(
                    "group/one relative flex min-h-9 w-full min-w-0 items-center rounded-[12px] border transition-[background-color,border-color,box-shadow] motion-reduce:transition-none",
                    oneStreamActive
                      ? "border-black/[0.08] bg-white shadow-[0_2px_8px_-2px_rgba(0,0,0,0.07),0_0_0_0.5px_rgba(0,0,0,0.03),inset_0_1px_0_rgba(255,255,255,0.9)] dark:border-white/[0.12] dark:bg-white/[0.10] dark:shadow-[0_2px_10px_-2px_rgba(0,0,0,0.45),inset_0_0.5px_0_rgba(255,255,255,0.16)]"
                      : "border-black/[0.05] bg-black/[0.025] hover:border-black/[0.09] hover:bg-black/[0.045] dark:border-white/[0.07] dark:bg-white/[0.04] dark:hover:border-white/[0.12] dark:hover:bg-white/[0.07]",
                  )}
                >
                <button
                  type="button"
                  data-testid="agent-history-pinned-one"
                  data-state={oneStreamActive ? "active" : undefined}
                  className="relative isolate flex min-h-9 min-w-0 flex-1 items-center justify-between gap-2.5 overflow-hidden rounded-[11px] py-2 pl-3 pr-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60"
                  onClick={() => onSelectOneStream?.()}
                  disabled={disabled || pinConflict}
                  aria-current={oneStreamActive ? "page" : undefined}
                  aria-label={pendingOneActionCount > 0 ? `One (${pendingOneActionCount} waiting)` : "One"}
                >
                  <HusshOneLockup variant="drawer" active={oneStreamActive} className="relative z-10" />
                  <span className="relative z-10 flex shrink-0 items-center gap-2">
                    <span className="text-[12px] font-normal leading-4 text-[color:var(--one-chat-meta)]">
                      Main chat
                    </span>
                    {pendingOneActionCount > 0 ? (
                      <span
                        data-testid="agent-history-pinned-one-badge"
                        className="shrink-0 rounded-full bg-[color:var(--app-accent)] px-2 py-0.5 text-[11px] font-semibold tabular-nums text-white"
                      >
                        {pendingOneActionCount}
                      </span>
                    ) : oneStreamActive ? (
                      <span
                        aria-hidden="true"
                        className="size-1.5 rounded-full bg-[color:var(--app-accent)]"
                      />
                    ) : null}
                  </span>
                  <MaterialRipple variant="none" effect="glass" disableHover />
                </button>
                {renderPinnedOneActions(false)}
                </div>
                <div
                  data-agent-history-chats-label
                  className="mt-2.5 flex items-center justify-between border-t border-[color:var(--one-chat-divider)] px-1 pb-0 pt-2.5 text-one-heading font-semibold text-[color:var(--one-chat-meta)]"
                >
                  <span>Chats</span>
                  {showFocusedCountBadge ? (
                    <span
                      data-testid="agent-history-chat-count"
                      className="shrink-0 whitespace-nowrap rounded-full bg-[color:var(--one-chat-field)] px-1.5 py-0.5 text-one-action font-medium tabular-nums text-[color:var(--one-chat-meta)]"
                    >
                      {visibleChatCount}
                    </span>
                  ) : null}
                </div>
              </div>
            ) : showPinnedPuppyStream ? (
              <div className="shrink-0 px-2.5 pb-2 pt-[calc(var(--agent-chat-header-safe-top,0px)+0.75rem)]">
                <div
                  data-agent-history-pinned-puppy-row
                  data-state="active"
                  className="group/puppy relative flex min-h-9 w-full min-w-0 items-center rounded-[12px] border border-black/[0.08] bg-white shadow-[0_2px_8px_-2px_rgba(0,0,0,0.07),0_0_0_0.5px_rgba(0,0,0,0.03),inset_0_1px_0_rgba(255,255,255,0.9)] transition-[background-color,border-color,box-shadow] motion-reduce:transition-none dark:border-white/[0.12] dark:bg-white/[0.10] dark:shadow-[0_2px_10px_-2px_rgba(0,0,0,0.45),inset_0_0.5px_0_rgba(255,255,255,0.16)]"
                >
                  <button
                    type="button"
                    data-testid="agent-history-pinned-puppy"
                    data-state="active"
                    className="relative isolate flex min-h-9 min-w-0 flex-1 items-center justify-between gap-2 overflow-hidden rounded-[11px] py-2 pl-3 pr-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60"
                    onClick={handleSelectPinnedPuppy}
                    disabled={disabled}
                    aria-label="Puppy One (On-device)"
                  >
                    <HusshOneLockup label="Puppy One" variant="drawer" active className="relative z-10" />
                    <span className="relative z-10 flex shrink-0 items-center gap-1 rounded-full border border-black/[0.06] bg-black/[0.035] px-2 py-0.5 text-one-action font-medium text-[color:var(--one-chat-meta)] dark:border-white/[0.10] dark:bg-white/[0.07]">
                      <Laptop className="size-3 shrink-0 text-[color:var(--app-accent)]" aria-hidden="true" />
                      <span>On-device</span>
                    </span>
                    <MaterialRipple variant="none" effect="glass" disableHover />
                  </button>
                </div>
                {!showUnifiedList ? (
                  <p
                    data-testid="agent-history-puppy-subtitle"
                    className="mt-2 px-1 text-one-caption text-muted-foreground"
                  >
                    Chats stay on your device.
                  </p>
                ) : null}
                <div
                  data-agent-history-chats-label
                  className="mt-2.5 border-t border-[color:var(--one-chat-divider)] px-1 pb-0 pt-2.5 text-one-heading font-semibold text-[color:var(--one-chat-meta)]"
                >
                  {listTitle}
                </div>
              </div>
            ) : null}
          </>
        )}

        {searchFirst ? searchControls : null}
        <div
          onScroll={() => {
            if (openMenuId !== null) setOpenMenuId(null);
          }}
          className={cn("min-h-0 flex-1 overflow-y-auto overscroll-contain pb-3 pt-2 scrollbar-thin scrollbar-thumb-black/10 dark:scrollbar-thumb-white/10 scrollbar-track-transparent", isMobileMode ? "px-[var(--page-inline-gutter-standard)]" : "px-2.5")}
        >
          {railMode ? <div className="h-2" aria-hidden="true" /> : null}

          {!railMode && surface === "one" ? driveActivity : null}

          {!railMode && !searchingMessages && localChatsLocked ? (
            <div
              data-testid="agent-history-local-locked"
              className="mb-2 flex items-center justify-between gap-2 rounded-[12px] border border-[color:var(--one-chat-divider)] bg-[color:var(--one-chat-field)] px-3 py-2"
            >
              <div className="flex min-w-0 items-center gap-2">
                <Lock className="size-3.5 shrink-0 text-[color:var(--one-chat-meta)]" aria-hidden="true" />
                <span className="min-w-0 whitespace-normal break-words text-one-caption text-foreground/85">
                  Local chats locked
                </span>
              </div>
              {onUnlockLocalChats ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="agent-history-unlock-local"
                  className="h-7 shrink-0 rounded-[8px] px-2.5 text-one-caption font-medium text-[color:var(--app-accent)] hover:bg-[color:var(--one-chat-row-hover)]"
                  onClick={onUnlockLocalChats}
                >
                  Unlock
                </Button>
              ) : null}
            </div>
          ) : null}

          {loading && !searchingMessages && chatConversations.length === 0 ? (
            <div className="space-y-2 py-2" aria-label="Loading chats" role="status">
              <div className="h-10 w-full animate-pulse rounded-[12px] bg-[color:var(--one-chat-field)] motion-reduce:animate-none" />
              <div className="h-10 w-full animate-pulse rounded-[12px] bg-[color:var(--one-chat-field)] motion-reduce:animate-none" />
              <div className="h-10 w-full animate-pulse rounded-[12px] bg-[color:var(--one-chat-field)] motion-reduce:animate-none" />
            </div>
          ) : null}

          {!railMode && !searchingMessages && !loading && chatConversations.length === 0 ? (
            <div className="my-3 flex flex-col items-center justify-center rounded-2xl border border-dashed border-[color:var(--one-chat-divider)] px-4 py-8 text-center">
              <div className="mb-2.5 grid h-10 w-10 place-items-center rounded-xl bg-[color:var(--one-chat-field)] text-muted-foreground">
                <MessageSquare className="h-5 w-5 opacity-70" aria-hidden="true" />
              </div>
              <p className="text-one-label font-semibold text-foreground/80">No chats yet</p>
              <p className="mt-1 text-one-caption text-muted-foreground">
                Start a new chat to begin your conversation with {surface === "puppy" ? "Puppy One" : "One"}.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-3.5 h-11 gap-1.5 rounded-full border-[color:var(--one-chat-divider)] bg-transparent px-3.5 text-xs font-medium hover:bg-[color:var(--one-chat-row-hover)] dark:border-[color:var(--one-chat-divider)] dark:bg-transparent"
                onClick={onCreateNew}
                disabled={createNewDisabled}
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Start new chat</span>
              </Button>
            </div>
          ) : null}

          {!railMode &&
          !searchingMessages && !loading &&
          chatConversations.length > 0 &&
          filteredConversations.length === 0 ? (
            <div className="my-3 flex flex-col items-center justify-center rounded-2xl border border-dashed border-[color:var(--one-chat-divider)] px-4 py-7 text-center">
              <div className="mb-2 grid h-9 w-9 place-items-center rounded-xl bg-[color:var(--one-chat-field)] text-muted-foreground">
                <Search className="h-4 w-4 opacity-70" aria-hidden="true" />
              </div>
              <p className="text-one-label font-semibold text-foreground/80">No matches found</p>
              <p className="mt-0.5 w-full max-w-[210px] min-w-0 whitespace-normal break-words text-one-caption text-muted-foreground">
                {`No chats match “${searchQuery.trim()}”`}
              </p>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="mt-2 h-8 text-xs text-muted-foreground hover:text-foreground"
                onClick={() => {
                  setSearchQuery("");
                }}
              >
                Clear search
              </Button>
            </div>
          ) : null}

          {searchingMessages ? (
            <div aria-label="Chat search results" aria-busy={search.pending} className="space-y-1 py-2">
              {search.titleOnly ? <p role="status" className="px-3 py-2 text-xs text-muted-foreground">Showing chat titles. Message search is not available yet.</p> : null}
              {search.results.map((result) => (
                <button key={`${result.conversation.id}:${result.messageId ?? "title"}`} type="button"
                  className="block min-h-11 w-full rounded-xl px-3 py-3 text-left hover:bg-[color:var(--one-chat-row-hover)] focus-visible:outline-2 focus-visible:outline-[color:var(--app-accent)]"
                  disabled={disabled} onClick={() => onSelectSearchResult?.(result)}>
                  {result.excerpt ? <p className="min-w-0 break-words text-one-body"><SearchExcerpt text={result.excerpt} query={searchQuery} /></p> : null}
                  <p className={cn("mt-1 min-w-0 whitespace-normal break-words text-one-caption", result.excerpt ? "text-muted-foreground" : "text-foreground")}>
                    {displayConversationLabel(result.conversation)}
                    {result.createdAt ? <span className="inline-block whitespace-nowrap"> · {formatRelativeTime(parseChatTimestamp(result.createdAt)?.getTime() ?? 0)}</span> : null}
                  </p>
                </button>
              ))}
              {search.pending ? <div role="status" className="flex min-h-11 items-center gap-2 px-3 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin motion-reduce:animate-none" />Searching messages</div> : null}
              {search.error ? <div role="status" className="px-3 py-3 text-sm text-muted-foreground">Search couldn’t finish. <Button variant="ghost" size="sm" onClick={search.retry}>Try again</Button></div> : null}
              {!search.pending && !search.error && !search.incomplete && !search.results.length ? <p role="status" className="px-3 py-8 text-center text-sm text-muted-foreground">No matches found</p> : null}
              {search.limited ? <p className="px-3 py-2 text-xs text-muted-foreground">Refine your search for more matches.</p> : null}
              {search.incomplete ? <p role="status" className="px-3 py-2 text-xs text-muted-foreground">Some chats couldn’t be searched.</p> : null}
              {!search.pending && search.hasMore && !search.error ? <Button variant="ghost" className="min-h-11 w-full" onClick={search.more}>More results</Button> : null}
            </div>
          ) : conversationList}
        </div>
        {onGetApp || onOpenConnectors ? (
          // Pinned below the list: it scrolls, these never do.
          <div
            data-agent-history-footer
            className={cn("shrink-0 space-y-0.5 border-t border-[color:var(--one-chat-divider)] py-2", isMobileMode ? "px-[var(--page-inline-gutter-standard)]" : "px-2.5")}
          >
            {onGetApp ? (
              <ShellActionSurface
                variant="pill"
                type="button"
                wrapperClassName="w-full"
                data-testid="agent-history-get-app"
                className={footerButtonClassName}
                contentClassName={isMobileMode ? "gap-[var(--app-side-pane-row-gap)] sm:gap-[var(--app-side-pane-row-gap)]" : undefined}
                onClick={(event) => onGetApp(event.currentTarget)}
                aria-label="Get the app"
                aria-haspopup="dialog"
                aria-expanded={getAppOpen}
                title={railMode ? "Get the app" : undefined}
                {...shortcutInteraction}
              >
                <DownloadAppIcon className={cn("shrink-0 text-foreground", isMobileMode ? "size-[22px]" : "size-[18px]")} aria-hidden="true" />
                {railMode ? null : <span data-agent-history-row-title className="min-w-0 whitespace-normal break-words">Get the app</span>}
              </ShellActionSurface>
            ) : null}
            {onOpenConnectors ? (
              <ShellActionSurface
                variant="pill"
                type="button"
                wrapperClassName="w-full"
                className={footerButtonClassName}
                contentClassName={isMobileMode ? "gap-[var(--app-side-pane-row-gap)] sm:gap-[var(--app-side-pane-row-gap)]" : undefined}
                onClick={(event) => onOpenConnectors(event.currentTarget)}
                data-chat-connectors-button
                aria-label="Open Connectors"
                title={railMode ? "Connectors" : undefined}
              >
                <ConnectorsShortcutIcon className={cn("shrink-0 text-foreground", isMobileMode ? "size-[22px]" : "size-[18px]")} aria-hidden="true" />
                {railMode ? null : <span data-agent-history-row-title className="min-w-0 whitespace-normal break-words">Connectors</span>}
              </ShellActionSurface>
            ) : null}
          </div>
        ) : null}
        {searchFirst ? null : searchControls}
        </SidePanelMotionBody>
      </aside>

      <AlertDialog
        open={deleteAllowed}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>Delete chat?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes this chat and its exchanges from chat history and One&apos;s conversation context.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={Boolean(deleteTarget && actionPendingId === deleteTarget.id)}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={Boolean(deleteTarget && actionPendingId === deleteTarget.id)}
              onClick={(event) => {
                event.preventDefault();
                void confirmDelete();
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={clearMainAllowed}
        onOpenChange={(open) => {
          if (!open) setClearMainTarget(null);
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>Clear main chat?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently clears the messages in Main chat and opens a fresh Main chat. Your saved Memory and other chats stay untouched.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={Boolean(clearMainTarget && actionPendingId === clearMainTarget.id)}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={Boolean(clearMainTarget && actionPendingId === clearMainTarget.id)}
              onClick={(event) => {
                event.preventDefault();
                void confirmClearMainChat();
              }}
            >
              Clear chat
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function SearchExcerpt({ text, query }: { text: string; query: string }) {
  const clean = stripSearchExcerptMarkdown(text);
  const normalized = query.trim().toLocaleLowerCase();
  const position = clean.toLocaleLowerCase().indexOf(normalized);
  if (!normalized || position < 0) return clean;
  return <>{clean.slice(0, position)}<mark className="bg-transparent font-semibold text-foreground">{clean.slice(position, position + normalized.length)}</mark>{clean.slice(position + normalized.length)}</>;
}
