"use client";

import { parseChatTimestamp } from "@/lib/agent/chat-time-separators";
import type { ChatHistorySearch } from "@/lib/agent/use-chat-history-search";
import type { AgentChatSearchResult } from "@/lib/services/agent-chat-client";
import type { NativeDrawerActions } from "@/lib/capacitor/native-drawer-presentation";
import type { NativeDrawerSection } from "@/lib/capacitor/native-drawers";
import { useNativeDrawerPresentation } from "@/lib/capacitor/use-native-drawer-presentation";
import type { AgentChatConversation } from "@/lib/services/agent-chat-client";
import { conversationGroupKey, conversationTimestamp, displayConversationLabel, formatRelativeTime, GROUP_LABELS, GROUP_ORDER, focusedHistory, historyCategories, normalizeCategoryLabel, normalizeTitle, resolveConversationCategory, STANDARD_CHAT_CATEGORIES } from "./agent-history-sidebar";

export type HistoryPort = {
  owner: string | null;
  vaultEpoch: number;
  ready: boolean;
  disabled?: boolean;
  createDisabled?: boolean;
  open: boolean;
  surface: "one" | "puppy";
  conversations: readonly AgentChatConversation[];
  search?: ChatHistorySearch;
  selectSearchResult?: (result: AgentChatSearchResult) => void;
  selected: string | null;
  pending: string | null;
  loading: boolean;
  create: () => void;
  select: (id: string) => void;
  rename: (id: string, title: string) => void | Promise<void>;
  remove: (id: string) => void | Promise<void>;
  setOpen: (open: boolean) => void;
  openConnectors?: () => void;
  openDriveReview?: () => void;
  pinnedOne?: { id: string | null; selected: boolean; waiting: number; select: () => void };
  categorize?: (id: string, label: string | null) => void | Promise<void>;
};

/** Explicit private port: IDs are presentation handles, never DOM inference or
 * native routing. Existing workspace callbacks retain all operation authority. */
export function nativeHistoryProjection(port: HistoryPort, handles = new Map<string, string>()) {
  const actions: NativeDrawerActions = { rows: new Map(), open: () => port.setOpen(true), close: () => port.setOpen(false) };
  const rows = new Map<string, (typeof port.conversations)[number][]>();
  const now = Date.now();
  const pinned = port.surface === "one" ? port.pinnedOne : undefined;
  const focused = focusedHistory(port.conversations, pinned?.id ?? null, Boolean(pinned));
  const categories = [...STANDARD_CHAT_CATEGORIES, ...historyCategories(focused).customNames];
  for (const conversation of [...focused].sort((a, b) => conversationTimestamp(b) - conversationTimestamp(a))) {
    const group = conversationGroupKey(conversationTimestamp(conversation), now);
    rows.set(group, [...rows.get(group) ?? [], conversation]);
  }
  const callbacks = new Map(actions.rows);
  callbacks.set("new", () => port.create());
  const enabled = port.ready && !port.disabled;
  const createEnabled = port.ready && !(port.createDisabled ?? port.disabled);
  const sections: NativeDrawerSection[] = [{ id: "create", rows: [{ id: "new", label: "New chat", symbol: "square.and.pencil", enabled: createEnabled }] }];
  if (pinned) {
    callbacks.set("one-stream", pinned.select);
    sections.unshift({ id: "pinned", rows: [{ id: "one-stream", label: "One", detail: "Main chat",
      selected: pinned.selected, enabled, ...(pinned.waiting > 0 ? { trailing: String(pinned.waiting) } : {}) }] });
  }
  const searchHandles = new Set(port.search?.results.map(result =>
    `search:${port.surface}:${result.conversation.id}:${result.messageId ?? "title"}`));
  for (const key of handles.keys()) if (key.startsWith("search:") && !searchHandles.has(key)) handles.delete(key);
  if (port.search?.query.trim()) {
    const searchRows = port.search.results.map((result) => {
      const key = `search:${port.surface}:${result.conversation.id}:${result.messageId ?? "title"}`;
      let id = handles.get(key);
      if (!id) { id = `match-${crypto.randomUUID()}`; handles.set(key, id); }
      callbacks.set(id, () => port.selectSearchResult?.(result));
      return { id, label: result.excerpt || displayConversationLabel(result.conversation),
        detail: result.excerpt ? [displayConversationLabel(result.conversation), result.createdAt ? formatRelativeTime(parseChatTimestamp(result.createdAt)?.getTime() ?? 0) : ""].filter(Boolean).join(" · ") : undefined, enabled };
    });
    const pinnedSections = sections.filter(section => section.id === "pinned");
    sections.splice(0, sections.length, ...pinnedSections, { id: "create", rows: [{ id: "new", label: "New chat", symbol: "square.and.pencil", enabled: createEnabled }] },
      { id: "search-results", rows: searchRows });
    if (port.search.titleOnly) sections.push({ id: "search-availability", rows: [{ id: "title-search-only", label: "Showing chat titles. Message search is not available yet.", enabled: false }] });
    if (port.search.error) {
      callbacks.set("search-retry", port.search.retry);
      sections.push({ id: "search-status", rows: [{ id: "search-retry", label: "Search couldn’t finish. Try again", enabled }] });
    } else if (!port.search.pending && !port.search.incomplete && !searchRows.length) {
      sections.push({ id: "search-empty", rows: [{ id: "no-matches", label: "No matches found", enabled: false }] });
    }
    if (port.search.hasMore && !port.search.pending && !port.search.error) {
      callbacks.set("search-more", port.search.more);
      sections.push({ id: "search-more-section", rows: [{ id: "search-more", label: "More results", enabled }] });
    }
    if (port.search.limited) sections.push({ id: "search-limit", rows: [{ id: "refine-search", label: "Refine your search for more matches.", enabled: false }] });
    if (port.search.incomplete) sections.push({ id: "search-incomplete", rows: [{ id: "incomplete", label: "Some chats couldn’t be searched.", enabled: false }] });
  }
  for (const key of port.search?.query.trim() ? [] : GROUP_ORDER) {
    const group = rows.get(key);
    if (!group) continue;
    sections.push({ id: `group-${key}`, title: GROUP_LABELS[key], rows: group.map(conversation => {
      const key = `${port.surface}:${conversation.id}`;
      let id = handles.get(key);
      if (!id) { id = `chat-${crypto.randomUUID()}`; handles.set(key, id); }
      const renameActionId = `${id}-rename`, deleteActionId = `${id}-delete`;
      callbacks.set(id, () => port.select(conversation.id));
      callbacks.set(renameActionId, choice => {
        const title = normalizeTitle(choice.text ?? "");
        if (!title || title.length > 160) return;
        return port.rename(conversation.id, title);
      });
      callbacks.set(deleteActionId, () => port.remove(conversation.id));
      const categoryActionId = port.surface === "one" && port.categorize ? `${id}-category` : undefined;
      if (categoryActionId) {
        callbacks.set(categoryActionId, choice => {
          if (choice.text === undefined && conversation.category_source === "custom") return port.categorize?.(conversation.id, null);
          if (!choice.text || choice.text.length > 32) return;
          const label = normalizeCategoryLabel(choice.text);
          if (label) return port.categorize?.(conversation.id, label);
        });
      }
      const historyTopic = { label: resolveConversationCategory(conversation), custom: conversation.category_source === "custom", actionId: categoryActionId };
      const detail = formatRelativeTime(conversationTimestamp(conversation));
      return { id, label: displayConversationLabel(conversation), ...(detail ? { detail } : {}), renameActionId, deleteActionId, historyTopic,
        enabled, selected: conversation.id === port.selected, pending: conversation.id === port.pending };
    }) });
  }
  const footer: NativeDrawerSection["rows"][number][] = [];
  if (port.surface === "one" && port.openConnectors) {
    callbacks.set("connectors", port.openConnectors);
    footer.push({ id: "connectors", label: "Connectors", symbol: "puzzlepiece.extension", enabled });
  }
  if (port.surface === "one" && port.openDriveReview) {
    callbacks.set("drive-review", port.openDriveReview);
    footer.push({ id: "drive-review", label: "Drive sharing", symbol: "folder", enabled });
  }
  if (footer.length) sections.push({ id: "footer", rows: footer });
  if (port.search) callbacks.set("history-query", choice => port.search?.setQuery(choice.text ?? ""));
  return { sections, historySearch: port.search ? { id: "history-query", query: port.search.query,
    pending: port.search.pending } : undefined,
    historyCategories: categories, actions: { ...actions, rows: callbacks } };
}

export function useNativeHistoryPresentation(port: HistoryPort): "web" | "preparing" | "native" | "blocked" {
  return useNativeDrawerPresentation({ family: "history", owner: port.owner, vaultEpoch: port.vaultEpoch,
    ready: port.ready, open: port.open, title: port.surface === "puppy" ? "Puppy chats" : "Chats",
    searchable: true, historyMessageSearch: !!port.search, loading: port.loading, project: handles => nativeHistoryProjection(port, handles) });
}
