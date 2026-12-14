"use client";

import { FormEvent, useEffect, useMemo, useState, type ReactNode } from "react";
import { useShortcutIconMotion } from "@/lib/morphy-ux/hooks/use-shortcut-icon-motion";
import {
  ConnectorsShortcutIcon,
  CheckIcon as Check,
  DownloadAppIcon,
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
import { MaterialRipple } from "@/lib/morphy-ux/material-ripple";
import type { ChatHistorySearch } from "@/lib/agent/use-chat-history-search";
import type { AgentChatSearchResult } from "@/lib/services/agent-chat-client";
import type { AgentChatConversation } from "@/lib/services/agent-chat-client";
import { parseChatTimestamp } from "@/lib/agent/chat-time-separators";
import { cn } from "@/lib/utils";

type AgentHistorySidebarProps = {
  conversations: AgentChatConversation[];
  search?: ChatHistorySearch;
  onSelectSearchResult?: (result: AgentChatSearchResult) => void;
  activeConversationId: string | null;
  loading?: boolean;
  disabled?: boolean;
  /** Local draft reset can remain available while saved history is locked. */
  createNewDisabled?: boolean;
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
  onClose?: () => void;
  onToggleCollapsed?: () => void;
  onOpenConnectors?: (trigger: HTMLButtonElement) => void;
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
  /** Optional authoritative server total when the conversation list is page-capped. */
  totalConversationCount?: number | null;
  /** True when additional conversations exist beyond the currently loaded page. */
  hasMoreConversations?: boolean;
  onSelectOneStream?: () => void;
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
  conversation: Pick<AgentChatConversation, "title">,
): boolean {
  return normalizeTitle(conversation.title).toLowerCase() === "one";
}

export function focusedHistory(conversations: readonly AgentChatConversation[], pinnedId: string | null, showsOne: boolean) {
  const seen = new Set<string>();
  const unique: AgentChatConversation[] = [];
  for (const item of conversations) {
    if (!item?.id || seen.has(item.id)) continue;
    if (showsOne && (item.id === pinnedId || isPinnedOneStreamConversation(item))) {
      continue;
    }
    seen.add(item.id);
    unique.push(item);
  }
  return unique;
}

const SERVER_CONVERSATION_PAGE_CAP = 20;
const HISTORY_MENU_CONTENT_CLASS =
  "flex w-max min-w-[9.5rem] max-w-[calc(100vw-24px)] flex-col gap-1 rounded-[17px] border border-[color:var(--app-glass-border)] bg-[color:var(--one-chat-menu,var(--popover))] p-1.5 text-foreground shadow-[0_12px_32px_-10px_rgba(0,0,0,0.22),0_2px_8px_rgba(0,0,0,0.06)] dark:shadow-[0_12px_32px_-8px_rgba(0,0,0,0.7),0_2px_8px_rgba(0,0,0,0.4)]";
const HISTORY_MENU_ITEM_CLASS =
  "flex h-11 w-full cursor-pointer items-center gap-3 rounded-[11px] px-3.5 py-0 text-[15px] leading-none focus:!bg-[color:var(--one-chat-row-active)] focus:!text-foreground [&_svg]:!size-[18px] [&_svg]:shrink-0";
const HISTORY_MENU_DESTRUCTIVE_ITEM_CLASS =
  "flex h-11 w-full cursor-pointer items-center gap-3 rounded-[11px] px-3.5 py-0 text-[15px] leading-none data-[variant=destructive]:*:[svg]:!text-inherit focus:!bg-[color:var(--one-chat-row-active)] [&_svg]:!size-[18px] [&_svg]:shrink-0";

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

function conversationLabel(conversation: AgentChatConversation): string {
  const title = normalizeTitle(conversation.title);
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
  search,
  onSelectSearchResult,
  activeConversationId,
  loading = false,
  disabled = false,
  createNewDisabled = disabled,
  actionPendingId,
  className,
  collapsed = false,
  drawerOpen = true,
  mode = "desktop",
  hideCloseButton = false,
  closeControl,
  surface = "one",
  onClose,
  onToggleCollapsed,
  onOpenConnectors,
  onGetApp,
  getAppOpen = false,
  driveActivity,
  pinnedOneConversationId = null,
  oneStreamActive = false,
  pendingOneActionCount = 0,
  totalConversationCount = null,
  hasMoreConversations = false,
  onSelectOneStream,
  onCreateNew,
  onSelectConversation,
  onRenameConversation,
  onDeleteConversation,
}: AgentHistorySidebarProps) {
  const shortcutInteraction = useShortcutIconMotion();
  const isMobileMode = mode === "mobile";
  const showPinnedOneStream = surface === "one" && Boolean(onSelectOneStream);
  // Neutral on the default path, owned when the other agent is on screen.
  const listTitle = surface === "puppy" ? "Puppy chats" : "Chats";
  const puppyFootnote =
    surface === "puppy" ? (
      <p className="mt-1 text-[12px] text-muted-foreground">
        Puppy One&apos;s chats stay on your machine.
      </p>
    ) : null;
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<AgentChatConversation | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [localSearchQuery, setLocalSearchQuery] = useState("");

  useEffect(() => {
    if (!drawerOpen) {
      setOpenMenuId(null);
    }
  }, [drawerOpen]);
  const searchQuery = search?.query ?? localSearchQuery;
  const setSearchQuery = search?.setQuery ?? setLocalSearchQuery;
  const searchingMessages = !!search && !!searchQuery.trim();

  const trimmedQuery = searchQuery.trim().toLowerCase();

  const pinnedOneConversation = useMemo(
    () =>
      pinnedOneConversationId
        ? conversations.find((c) => c.id === pinnedOneConversationId) ?? null
        : null,
    [conversations, pinnedOneConversationId],
  );

  const chatConversations = useMemo(
    () => focusedHistory(conversations, pinnedOneConversationId, showPinnedOneStream),
    [conversations, pinnedOneConversationId, showPinnedOneStream],
  );

  const filteredConversations = useMemo(() => {
    if (!trimmedQuery) return chatConversations;
    return chatConversations.filter((conversation) =>
      displayConversationLabel(conversation).toLowerCase().includes(trimmedQuery),
    );
  }, [chatConversations, trimmedQuery]);

  const uniqueConversationCount = useMemo(() => {
    const ids = new Set<string>();
    for (const conversation of conversations) {
      if (conversation?.id) ids.add(conversation.id);
    }
    return ids.size;
  }, [conversations]);

  const displayedChatCount = trimmedQuery
    ? filteredConversations.length
    : typeof totalConversationCount === "number" && totalConversationCount >= chatConversations.length
      ? totalConversationCount
      : chatConversations.length;
  const chatCountIsPageCapped =
    !trimmedQuery &&
    totalConversationCount == null &&
    (hasMoreConversations || uniqueConversationCount === SERVER_CONVERSATION_PAGE_CAP);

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

  const startRename = (conversation: AgentChatConversation) => {
    setRenamingId(conversation.id);
    setRenameValue(displayConversationLabel(conversation));
  };

  const cancelRename = () => {
    setRenamingId(null);
    setRenameValue("");
  };

  const submitRename = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!renamingId) return;
    const nextTitle = normalizeTitle(renameValue);
    if (!nextTitle) return;
    try {
      await onRenameConversation(renamingId, nextTitle);
      cancelRename();
    } catch {
      // The owning workspace reports the error. Preserve the editor and its
      // typed value so a transient failure can be retried without retyping.
    }
  };

  const confirmDelete = () => {
    if (!deleteTarget) return;
    const targetId = deleteTarget.id;
    setDeleteTarget(null);
    void Promise.resolve(onDeleteConversation(targetId)).catch(() => undefined);
  };

  const renderConversationItem = (conversation: AgentChatConversation) => {
    const title = displayConversationLabel(conversation);
    const active = conversation.id === activeConversationId;
    const pending = actionPendingId === conversation.id;
    const isRenaming = renamingId === conversation.id;
    const timeLabel = formatRelativeTime(conversationTimestamp(conversation));

    if (collapsed && !isMobileMode) {
      return (
        <div
          key={conversation.id}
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
            onClick={() => onSelectConversation(conversation.id)}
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
        key={conversation.id}
        data-agent-history-row
        data-state={active ? "active" : undefined}
        role="listitem"
        className={cn(
          "group relative overflow-hidden rounded-[12px] transition-colors motion-reduce:transition-none duration-150",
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
            onSubmit={submitRename}
            className="flex items-center gap-1 rounded-[12px] bg-[color:var(--one-chat-raised)] p-1 ring-1 ring-[color:var(--one-chat-divider)]"
          >
            <Input
              value={renameValue}
              onChange={(event) => setRenameValue(event.target.value)}
              className={cn("h-7 min-w-0 flex-1 border-0 bg-transparent px-2 text-xs font-normal text-foreground focus-visible:ring-0", isMobileMode && "h-11 text-[13px]")}
              maxLength={160}
              autoFocus
              disabled={pending}
              aria-label="Rename chat"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
            />
            <Button
              type="submit"
              variant="ghost"
              size="icon-xs"
              className={isMobileMode ? "h-11 w-11 text-[color:var(--app-accent)] hover:bg-[color:var(--one-chat-field)]" : "h-6 w-6 text-emerald-600 hover:bg-emerald-500/10 hover:text-emerald-500 dark:text-emerald-400"}
              disabled={pending || !normalizeTitle(renameValue)}
              aria-label="Save chat name"
            >
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className={cn("h-6 w-6 text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground", isMobileMode && "h-11 w-11")}
              onClick={cancelRename}
              disabled={pending}
              aria-label="Cancel rename"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </form>
        ) : (
          // Age follows the title in its text flow, not a second trailing
          // column. Only the action target reserves space at the row edge.
          <div className={cn("relative flex min-w-0 items-center", !isMobileMode && "pr-1")}>
            <button
              type="button"
              className={cn(
                "block min-w-0 flex-1 rounded-[12px] text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60",
                isMobileMode && "relative isolate overflow-hidden",
                // Keep the complete title readable on touch without relying on hover,
                // with symmetric 12px leading inset matching the pinned Main chat row.
                isMobileMode ? "min-h-11 !py-2 !pl-3 !pr-1" : "min-h-9 py-2 pl-3 pr-1",
                active ? "font-medium text-foreground" : "font-normal text-foreground/85 group-hover:text-foreground"
              )}
              onClick={() => onSelectConversation(conversation.id)}
              disabled={disabled || pending}
              aria-current={active ? "page" : undefined}
              title={title}
            >
              <span className="flex min-w-0 items-center gap-2.5">
              <span data-agent-history-row-title
                className={cn("min-w-0 flex-1 truncate leading-[1.35]", isMobileMode ? "text-[13.5px]" : "text-[13.5px]")}>
                {title}
              </span>

              {timeLabel ? (
                <time
                  data-agent-history-row-description
                  dateTime={(() => {
                    const ts = conversationTimestamp(conversation);
                    const parsed = ts ? new Date(ts) : null;
                    return parsed && Number.isFinite(parsed.getTime())
                      ? parsed.toISOString()
                      : undefined;
                  })()}
                  className={cn(
                    "shrink-0 whitespace-nowrap text-[11px] tabular-nums font-normal text-[color:var(--one-chat-meta)]/85",
                    // Opacity preserves inline geometry on hover and focus.
                    !isMobileMode &&
                      "opacity-0 transition-opacity motion-reduce:transition-none group-hover:opacity-100 group-focus-within:opacity-100 group-has-[[data-state=open]]:opacity-100",
                  )}
                >
                  {timeLabel}
                </time>
              ) : null}
              </span>
              {isMobileMode ? <MaterialRipple variant="none" effect="fade" disabled={disabled || pending} disableHover className="z-10" /> : null}
            </button>

            <div
              className={cn(
                isMobileMode
                  ? "flex w-11 shrink-0 items-center justify-center transition-opacity duration-150 motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:opacity-35 [@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-focus-within:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-has-[[data-state=open]]:opacity-100"
                  : "flex w-8 shrink-0 items-center justify-center",
                // Touch keeps it visible; desktop reveals it with the time,
                // on hover or keyboard focus (focusing the row shows it before
                // Tab reaches it), and holds it while the menu is open.
                !isMobileMode && !pending &&
                  "opacity-0 transition-opacity motion-reduce:transition-none group-hover:opacity-100 group-focus-within:opacity-100 group-has-[[data-state=open]]:opacity-100",
              )}
            >
              {pending ? (
                <span role="status" aria-label={`Deleting ${title}`} className={cn("grid place-items-center text-muted-foreground", isMobileMode ? "h-11 w-11" : "h-8 w-8")}>
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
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
                      "group/row-actions rounded-[8px] bg-transparent p-0 text-foreground/65 shadow-none hover:opacity-100 focus-visible:border-transparent focus-visible:opacity-100 focus-visible:ring-0 data-[state=open]:bg-transparent",
                      isMobileMode ? "flex h-11 w-11 items-center justify-center" : "grid h-8 w-8 place-items-center",
                    )}
                    disabled={disabled || pending}
                    onClick={(event) => event.stopPropagation()}
                    aria-label={`Open actions for ${title}`}
                  >
                    <span
                      data-agent-history-row-action-pill
                      className={cn(
                        "grid place-items-center rounded-[8px] transition-colors duration-[120ms] motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:group-hover/row-actions:bg-foreground/[0.08] [@media(hover:hover)_and_(pointer:fine)]:group-hover/row-actions:text-foreground group-focus-visible/row-actions:ring-2 group-focus-visible/row-actions:ring-[color:var(--app-accent)]/50 group-data-[state=open]/row-actions:bg-foreground/[0.10] group-data-[state=open]/row-actions:text-foreground",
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
                  // Beside the row on desktop, as in the reference; in the
                  // phone drawer there is no room to the right, so below it.
                  side={isMobileMode ? "bottom" : "right"}
                  align={isMobileMode ? "end" : "start"}
                  sideOffset={isMobileMode ? 6 : 10}
                  alignOffset={isMobileMode ? 0 : -6}
                  collisionPadding={12}
                  // Drawer menus share Profile's material even through a portal.
                  className={HISTORY_MENU_CONTENT_CLASS}
                >
                  {/* Concentric 11px inner radius inside 17px card with 6px padding; symmetric vertical centering keeps icon and text centered inside the hover pill. */}
                  <DropdownMenuItem
                    className={HISTORY_MENU_ITEM_CLASS}
                    onSelect={() => startRename(conversation)}
                  >
                    <Pencil aria-hidden="true" />
                    <span>Rename</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    variant="destructive"
                    // Inherit the row color even when it transitions on focus.
                    className={HISTORY_MENU_DESTRUCTIVE_ITEM_CLASS}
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
  };

  const railMode = collapsed && !isMobileMode;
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
          isMobileMode ? "h-11 text-[16px]" : "h-9 text-[14px]",
        )}
      />
      <SearchClearButton
        visible={searchQuery.length > 0}
        label="Clear chat search"
        onClear={() => setSearchQuery("")}
      />
    </div>
  );
  // Quiet list rows, as in the reference: no pill outline or glass, only a
  // hover fill. The shared control keeps its focus ring and ripple.
  const footerButtonClassName = cn(
    "h-11 min-h-11 w-full rounded-[12px] border-transparent bg-transparent text-[14px] font-medium text-foreground shadow-none [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[color:var(--one-chat-row-hover)] sm:text-[14px]",
    railMode ? "justify-center px-0 sm:px-0" : "justify-start gap-3 px-3 sm:gap-3 sm:px-3",
    isMobileMode && "text-[13px] sm:text-[13px]",
  );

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
          <div data-stationary-panel-chrome data-agent-history-header data-agent-history-header-layout="aligned" className="flex h-[var(--agent-chat-header-row-height)] shrink-0 items-center gap-3 px-[var(--agent-chat-header-inline-gutter)]">
              {onClose && !hideCloseButton ? (
                <span data-agent-history-close>{closeControl ?? <ShellActionSurface
                  variant="icon" className="size-11 !border-0 !bg-transparent !shadow-none text-foreground" onClick={onClose}
                  aria-label="Close chat history" title="Close chat history"
                ><span aria-hidden="true" className="pointer-events-none flex size-9 items-center justify-center rounded-full border border-[color:var(--app-glass-border)] bg-[color:var(--profile-pane-surface-soft,var(--app-glass-surface))]"><AnimatedMenuCrossIcon isOpen /></span></ShellActionSurface>}</span>
              ) : null}
              <div className="flex min-w-0 items-center gap-2">
                <h2 data-agent-history-title className="truncate text-[20px] font-semibold leading-[23px] tracking-[-0.025em] text-foreground">
                  {listTitle}
                </h2>
                {!searchingMessages && displayedChatCount > 0 ? (
                  <span
                    data-agent-history-count
                    aria-label={chatCountIsPageCapped ? `${displayedChatCount} or more chats` : `${displayedChatCount} chats`}
                    className="rounded-full bg-[color:var(--one-chat-field)] px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums text-[color:var(--one-chat-meta)]"
                  >
                    {chatCountIsPageCapped ? `${displayedChatCount}+` : displayedChatCount}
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
                    "group relative flex min-h-11 w-full min-w-0 items-center overflow-hidden rounded-[12px] transition-colors duration-150 motion-reduce:transition-none",
                    oneStreamActive
                      ? "bg-foreground/[0.048] text-foreground shadow-[inset_0_0_0_0.5px_color-mix(in_srgb,var(--foreground)_4%,transparent)] dark:bg-white/[0.068] dark:shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.09)]"
                      : "text-foreground/85 hover:bg-foreground/[0.048] hover:text-foreground dark:hover:bg-white/[0.068]",
                  )}
                >
                  <button
                    type="button"
                    data-testid="agent-history-pinned-one"
                    data-state={oneStreamActive ? "active" : undefined}
                    className={cn(
                      "group/one relative isolate flex min-h-11 min-w-0 flex-1 items-center justify-between gap-2.5 overflow-hidden rounded-[12px] py-2 pl-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60",
                      pinnedOneConversation ? "pr-1" : "pr-3",
                    )}
                    onClick={() => onSelectOneStream?.()}
                    disabled={disabled}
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
                    <MaterialRipple variant="none" effect="fade" disabled={disabled} disableHover className="z-10" />
                  </button>
                  {pinnedOneConversation ? (
                    <div className="flex w-11 shrink-0 items-center justify-center transition-opacity duration-150 motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:opacity-35 [@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-focus-within:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-has-[[data-state=open]]:opacity-100">
                      <DropdownMenu
                        open={openMenuId === "main-chat"}
                        onOpenChange={(nextOpen) =>
                          setOpenMenuId(nextOpen ? "main-chat" : (current) => (current === "main-chat" ? null : current))
                        }
                      >
                        <DropdownMenuTrigger asChild>
                          <Button
                            type="button"
                            variant="bare"
                            size="icon-xs"
                            showRipple={false}
                            disabled={disabled || actionPendingId === pinnedOneConversation.id}
                            aria-label="Open actions for Main chat"
                            className="group/row-actions flex h-11 w-11 items-center justify-center rounded-[8px] bg-transparent p-0 text-foreground/65 shadow-none hover:opacity-100 focus-visible:border-transparent focus-visible:opacity-100 focus-visible:ring-0 data-[state=open]:bg-transparent"
                            onClick={(event) => event.stopPropagation()}
                          >
                            <span
                              data-agent-history-row-action-pill
                              className="grid size-8 place-items-center rounded-[8px] transition-colors duration-[120ms] motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:group-hover/row-actions:bg-foreground/[0.08] [@media(hover:hover)_and_(pointer:fine)]:group-hover/row-actions:text-foreground group-focus-visible/row-actions:ring-2 group-focus-visible/row-actions:ring-[color:var(--app-accent)]/50 group-data-[state=open]/row-actions:bg-foreground/[0.10] group-data-[state=open]/row-actions:text-foreground"
                            >
                              <MoreHorizontal className="size-4" weight="bold" aria-hidden="true" />
                            </span>
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent
                          data-one-chat-surface
                          data-app-pane-material="profile"
                          side="bottom"
                          align="end"
                          sideOffset={6}
                          collisionPadding={12}
                          className={HISTORY_MENU_CONTENT_CLASS}
                        >
                          <DropdownMenuItem
                            variant="destructive"
                            className={HISTORY_MENU_DESTRUCTIVE_ITEM_CLASS}
                            onSelect={() => {
                              setOpenMenuId(null);
                              setDeleteTarget(pinnedOneConversation);
                            }}
                          >
                            <Trash2 inheritColor aria-hidden="true" />
                            <span>Clear chat</span>
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
            {puppyFootnote}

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
                  "relative isolate grid h-10 w-10 place-items-center overflow-hidden rounded-[12px] border transition-[background-color,border-color,box-shadow] duration-[180ms] motion-reduce:transition-none outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60",
                  oneStreamActive
                    ? "border-black/[0.08] bg-white text-[color:var(--app-accent)] shadow-[0_2px_6px_rgba(0,0,0,0.06)] dark:border-white/[0.14] dark:bg-white/[0.12]"
                    : "border-black/[0.05] bg-black/[0.03] text-foreground/80 hover:bg-black/[0.06] hover:text-foreground dark:border-white/[0.08] dark:bg-white/[0.05]",
                )}
                onClick={() => onSelectOneStream?.()}
                disabled={disabled}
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
                    "group relative flex min-h-10 w-full min-w-0 items-center overflow-hidden rounded-[12px] pr-1 transition-colors duration-150 motion-reduce:transition-none",
                    oneStreamActive
                      ? "bg-[color:var(--one-chat-row-active)] text-foreground"
                      : "text-foreground/80 hover:bg-[color:var(--one-chat-row-hover)] hover:text-foreground",
                  )}
                >
                  <button
                    type="button"
                    data-testid="agent-history-pinned-one"
                    data-state={oneStreamActive ? "active" : undefined}
                    className={cn(
                      "group/one relative isolate flex min-h-10 min-w-0 flex-1 items-center justify-between gap-2.5 overflow-hidden rounded-[12px] py-2 pl-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60",
                      pinnedOneConversation ? "pr-1" : "pr-3",
                    )}
                    onClick={() => onSelectOneStream?.()}
                    disabled={disabled}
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
                    <MaterialRipple variant="none" effect="fade" disabled={disabled} disableHover className="z-10" />
                  </button>
                  {pinnedOneConversation ? (
                    <div className="flex w-8 shrink-0 items-center justify-center opacity-0 transition-opacity motion-reduce:transition-none group-hover:opacity-100 group-focus-within:opacity-100 group-has-[[data-state=open]]:opacity-100">
                      <DropdownMenu
                        open={openMenuId === "main-chat-desktop"}
                        onOpenChange={(nextOpen) =>
                          setOpenMenuId(nextOpen ? "main-chat-desktop" : (current) => (current === "main-chat-desktop" ? null : current))
                        }
                      >
                        <DropdownMenuTrigger asChild>
                          <Button
                            type="button"
                            variant="bare"
                            size="icon-xs"
                            showRipple={false}
                            disabled={disabled || actionPendingId === pinnedOneConversation.id}
                            aria-label="Open actions for Main chat"
                            className="group/row-actions grid h-8 w-8 shrink-0 place-items-center rounded-[8px] bg-transparent p-0 text-foreground/65 shadow-none hover:opacity-100 focus-visible:border-transparent focus-visible:opacity-100 focus-visible:ring-0 data-[state=open]:bg-transparent"
                            onClick={(event) => event.stopPropagation()}
                          >
                            <span
                              data-agent-history-row-action-pill
                              className="grid size-7 place-items-center rounded-[8px] transition-colors duration-[120ms] motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:group-hover/row-actions:bg-foreground/[0.08] [@media(hover:hover)_and_(pointer:fine)]:group-hover/row-actions:text-foreground group-focus-visible/row-actions:ring-2 group-focus-visible/row-actions:ring-[color:var(--app-accent)]/50 group-data-[state=open]/row-actions:bg-foreground/[0.10] group-data-[state=open]/row-actions:text-foreground"
                            >
                              <MoreHorizontal className="size-4" weight="bold" aria-hidden="true" />
                            </span>
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent
                          data-one-chat-surface
                          side="right"
                          align="start"
                          sideOffset={10}
                          alignOffset={-6}
                          collisionPadding={12}
                          className={HISTORY_MENU_CONTENT_CLASS}
                        >
                          <DropdownMenuItem
                            variant="destructive"
                            className={HISTORY_MENU_DESTRUCTIVE_ITEM_CLASS}
                            onSelect={() => {
                              setOpenMenuId(null);
                              setDeleteTarget(pinnedOneConversation);
                            }}
                          >
                            <Trash2 inheritColor aria-hidden="true" />
                            <span>Clear chat</span>
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  ) : null}
                </div>
                <div
                  data-agent-history-chats-label
                  className="mt-2.5 border-t border-[color:var(--one-chat-divider)] px-3 pb-0 pt-2.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[color:var(--one-chat-meta)]"
                >
                  Chats
                </div>
              </div>
            ) : null}
          </>
        )}

        {!isMobileMode && !railMode && puppyFootnote ? <div className="px-4">{puppyFootnote}</div> : null}

        <div
          onScroll={() => {
            if (openMenuId !== null) setOpenMenuId(null);
          }}
          className={cn("min-h-0 flex-1 overflow-y-auto overscroll-contain pb-3 pt-2 scrollbar-thin scrollbar-thumb-black/10 dark:scrollbar-thumb-white/10 scrollbar-track-transparent", isMobileMode ? "px-[var(--page-inline-gutter-standard)]" : "px-2.5")}
        >
          {railMode ? <div className="h-2" aria-hidden="true" /> : null}

          {!railMode && surface === "one" ? driveActivity : null}

          {loading ? (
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
              <p className="text-[13px] font-semibold text-foreground/80">No chats yet</p>
              <p className="mt-1 text-[11.5px] leading-relaxed text-muted-foreground">
                Start a new chat to begin your conversation with One.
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
              <p className="text-[13px] font-semibold text-foreground/80">No matches found</p>
              <p className="mt-0.5 max-w-[210px] truncate text-[11.5px] text-muted-foreground">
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
                  {result.excerpt ? <p className="line-clamp-3 text-[14px] leading-relaxed"><SearchExcerpt text={result.excerpt} query={searchQuery} /></p> : null}
                  <p className={cn("mt-1 truncate text-[12px]", result.excerpt ? "text-muted-foreground" : "text-foreground")}>
                    {displayConversationLabel(result.conversation)}
                    {result.createdAt ? ` · ${formatRelativeTime(parseChatTimestamp(result.createdAt)?.getTime() ?? 0)}` : ""}
                  </p>
                </button>
              ))}
              {search.pending ? <div role="status" className="flex min-h-11 items-center gap-2 px-3 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin motion-reduce:animate-none" />Searching messages…</div> : null}
              {search.error ? <div role="status" className="px-3 py-3 text-sm text-muted-foreground">Search couldn’t finish. <Button variant="ghost" size="sm" onClick={search.retry}>Try again</Button></div> : null}
              {!search.pending && !search.error && !search.incomplete && !search.results.length ? <p role="status" className="px-3 py-8 text-center text-sm text-muted-foreground">No matches found</p> : null}
              {search.limited ? <p className="px-3 py-2 text-xs text-muted-foreground">Refine your search for more matches.</p> : null}
              {search.incomplete ? <p role="status" className="px-3 py-2 text-xs text-muted-foreground">Some chats couldn’t be searched.</p> : null}
              {!search.pending && search.hasMore && !search.error ? <Button variant="ghost" className="min-h-11 w-full" onClick={search.more}>More results</Button> : null}
            </div>
          ) : railMode ? (
            <div
              className="space-y-1"
              role="list"
              aria-label="Conversation history"
            >
              {filteredConversations.map((conversation) =>
                renderConversationItem(conversation),
              )}
            </div>
          ) : (
            <div className="space-y-3">
              {groupedConversations.map((group) => (
                <div key={group.key}>
                  <div
                    data-agent-history-section-label
                    className={cn(
                      "pb-1 pt-1.5 font-normal text-[color:var(--one-chat-meta)]",
                      isMobileMode ? "!px-3 text-[12px]" : "px-3 text-[13.5px]",
                    )}
                  >
                    {group.label}
                  </div>
                  <div
                    className="space-y-px"
                    role="list"
                    aria-label={`${group.label} conversations`}
                  >
                    {group.items.map((conversation) =>
                      renderConversationItem(conversation),
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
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
                {railMode ? null : <span data-agent-history-row-title className="truncate">Get the app</span>}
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
                aria-label="Open Connectors"
                title={railMode ? "Connectors" : undefined}
              >
                <ConnectorsShortcutIcon className={cn("shrink-0 text-foreground", isMobileMode ? "size-[22px]" : "size-[18px]")} aria-hidden="true" />
                {railMode ? null : <span data-agent-history-row-title className="truncate">Connectors</span>}
              </ShellActionSurface>
            ) : null}
          </div>
        ) : null}
        {!railMode ? (
          <div
            data-agent-history-search-controls
            className={cn(
              "flex shrink-0 items-center gap-2 border-t border-[color:var(--one-chat-divider)] pt-3",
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
        ) : null}
        </SidePanelMotionBody>
      </aside>

      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deleteTarget && (deleteTarget.id === pinnedOneConversationId || isPinnedOneStreamConversation(deleteTarget))
                ? "Clear main chat?"
                : "Delete chat?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget && (deleteTarget.id === pinnedOneConversationId || isPinnedOneStreamConversation(deleteTarget))
                ? "This clears the messages in your main One conversation while keeping it ready for new messages."
                : "This removes the selected Agent conversation and its messages."}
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
              {deleteTarget && (deleteTarget.id === pinnedOneConversationId || isPinnedOneStreamConversation(deleteTarget))
                ? "Clear chat"
                : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function SearchExcerpt({ text, query }: { text: string; query: string }) {
  const normalized = query.trim().toLocaleLowerCase();
  const position = text.toLocaleLowerCase().indexOf(normalized);
  if (!normalized || position < 0) return text;
  return <>{text.slice(0, position)}<mark className="bg-transparent font-semibold text-foreground">{text.slice(position, position + normalized.length)}</mark>{text.slice(position + normalized.length)}</>;
}
