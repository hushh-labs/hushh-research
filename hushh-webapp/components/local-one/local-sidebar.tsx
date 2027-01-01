// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ElementType } from "react";

import { AgentHistorySidebar } from "@/components/agent/agent-history-sidebar";
import {
  ChevronUp,
  ClipboardList,
  Download,
  FileText,
  Globe,
  Lock,
  PanelLeftCloseIcon,
  Plus,
  UserRound,
} from "@/components/icons";
import { BOTTOM_NAVIGATION_ICONS } from "@/components/icons/bottom-navigation-icons";
import { LOCAL_PAGE_TITLES } from "@/components/local-one/local-page";
import { asConversation, useLocalChatSearch } from "@/components/local-one/use-local-chat-search";
import type { LocalAgentBridge, LocalChatSummary } from "@/lib/desktop/agent";
import type { LocalPageName } from "@/lib/desktop/local-pages";
import { cn } from "@/lib/utils";

const PAGES = [
  { name: "chat", label: "One" },
  { name: "dashboard", label: LOCAL_PAGE_TITLES.dashboard },
  { name: "connect", label: LOCAL_PAGE_TITLES.connect },
  { name: "feed", label: LOCAL_PAGE_TITLES.feed },
] as const;

/** The pages of One, the compact chat list, and the bottom-left Profile & vault menu. */
export function LocalSidebar({
  agent,
  chats,
  chatId,
  page,
  onPage,
  onToggleSidebar,
  onNewChat,
  onOpenChat,
  onRenameChat,
  onDeleteChat,
  onProfile,
  onTasks,
  onFiles,
  onTools,
  onBackUp,
  onLock,
}: {
  agent: LocalAgentBridge;
  /** Undefined until they are read. */
  chats: LocalChatSummary[] | undefined;
  chatId: string | undefined;
  page: LocalPageName;
  onPage: (page: LocalPageName) => void;
  onToggleSidebar?: () => void;
  onNewChat: () => void;
  onOpenChat: (chatId: string, messageId?: string | null) => void;
  onRenameChat: (chatId: string, title: string) => Promise<void>;
  onDeleteChat: (chatId: string) => Promise<void>;
  onProfile?: () => void;
  onTasks: () => void;
  onFiles: () => void;
  onTools: () => void;
  /** Retained for caller compatibility; model selection lives inline in the composer. */
  onChangeModel?: () => void;
  onBackUp: () => void;
  onLock: () => void;
}) {
  const search = useLocalChatSearch(agent);
  const conversations = useMemo(() => (chats ?? []).map(asConversation), [chats]);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const footerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!profileMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (footerRef.current && !footerRef.current.contains(event.target as Node)) {
        setProfileMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setProfileMenuOpen(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [profileMenuOpen]);

  const runMenuAction = (action: () => void) => () => {
    setProfileMenuOpen(false);
    // A sheet gives the keyboard back to what had it, and the menu line is gone by then.
    footerRef.current?.querySelector<HTMLElement>("[aria-haspopup=menu]")?.focus();
    action();
  };
  const box = useRef<HTMLDivElement>(null);
  const opened = chats?.some(({ id }) => id === chatId) ? chatId : undefined;

  // The open chat may be out of view, such as a new one at the top of a list that is scrolled down.
  useEffect(() => {
    if (opened)
      box.current
        ?.querySelector("[data-agent-history-row][data-state=active]")
        ?.scrollIntoView({ block: "nearest" });
  }, [opened]);

  return (
    <div ref={box} className="flex h-full min-h-0 flex-col bg-[color:var(--one-chat-sidebar)]" data-one-chat-surface>
      <div className="flex shrink-0 items-center justify-between px-2.5 pb-1 pt-2.5">
        {onToggleSidebar ? (
          <button
            type="button"
            onClick={onToggleSidebar}
            aria-label="Close sidebar"
            title="Close sidebar"
            className="grid size-8 place-items-center rounded-[8px] text-muted-foreground transition-colors hover:bg-[color:var(--one-chat-row-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
          >
            <PanelLeftCloseIcon aria-hidden className="size-4" />
          </button>
        ) : (
          <span aria-hidden className="size-8" />
        )}
        <button
          type="button"
          data-chat-new-button
          aria-label="New chat"
          onClick={onNewChat}
          className="inline-flex h-7 items-center justify-center gap-1 rounded-[8px] border border-[color:color-mix(in_oklab,var(--foreground)_12%,transparent)] bg-[color:var(--app-card-surface-default-solid,var(--background))] px-2.5 text-[12.5px] font-semibold text-foreground transition-colors hover:bg-[color:var(--one-chat-row-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
        >
          <Plus aria-hidden className="size-3.5" />
          New
        </button>
      </div>

      <nav aria-label="Pages" className="shrink-0 space-y-0.5 px-2.5 py-2">
        {PAGES.map(({ name, label }) => {
          const { icon, activeIcon } = BOTTOM_NAVIGATION_ICONS[name];
          return (
            <SidebarRow
              key={name}
              icon={(name === page && activeIcon) || icon}
              label={label}
              active={name === page}
              onClick={() => onPage(name)}
            />
          );
        })}
      </nav>

      <AgentHistorySidebar
        className="w-full flex-1 border-r-0 border-t"
        conversations={conversations}
        loading={!chats}
        search={search}
        searchFirst
        hideCreateButton
        compactRows
        ownedOrigin="local"
        showOriginLabels
        activeConversationId={page === "chat" ? (chatId ?? null) : null}
        onCreateNew={onNewChat}
        onSelectConversation={onOpenChat}
        onSelectSearchResult={({ conversation, messageId }) => onOpenChat(conversation.id, messageId)}
        onRenameConversation={onRenameChat}
        onDeleteConversation={onDeleteChat}
      />

      <div
        ref={footerRef}
        className="relative shrink-0 border-t border-[color:var(--one-chat-divider)] p-2"
      >
        {profileMenuOpen ? (
          <div
            role="menu"
            aria-label="Profile and workspace"
            className="absolute bottom-[calc(100%+6px)] left-2 right-2 z-30 rounded-[14px] border border-[color:color-mix(in_oklab,var(--foreground)_12%,transparent)] bg-[color:var(--app-card-surface-default-solid,var(--background))] p-1.5 shadow-[0_12px_28px_-8px_rgba(15,23,42,0.16)] dark:shadow-[0_12px_28px_-8px_rgba(0,0,0,0.55)]"
          >
            {onProfile ? (
              <>
                <PopoverMenuRow icon={UserRound} label="Profile & Settings" onClick={runMenuAction(onProfile)} />
                <div className="my-1 h-px bg-[color:var(--one-chat-divider)]" role="separator" />
              </>
            ) : null}
            <PopoverMenuRow icon={ClipboardList} label="Tasks" onClick={runMenuAction(onTasks)} />
            <PopoverMenuRow icon={FileText} label="Your files" active={page === "files"} onClick={runMenuAction(onFiles)} />
            <PopoverMenuRow icon={Globe} label="Search and voice" onClick={runMenuAction(onTools)} />
            <PopoverMenuRow icon={Download} label="Back up" onClick={runMenuAction(onBackUp)} />
            <div className="my-1 h-px bg-[color:var(--one-chat-divider)]" role="separator" />
            <PopoverMenuRow icon={Lock} label="Lock" onClick={runMenuAction(onLock)} />
          </div>
        ) : null}

        <button
          type="button"
          data-testid="local-sidebar-profile-trigger"
          aria-haspopup="menu"
          aria-expanded={profileMenuOpen}
          onClick={() => setProfileMenuOpen((open) => !open)}
          className="flex w-full items-center justify-between gap-2 rounded-[10px] px-2 py-1.5 text-left transition-colors hover:bg-[color:var(--one-chat-row-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
        >
          <span className="flex min-w-0 items-center gap-2">
            <span className="grid size-6 shrink-0 place-items-center rounded-full border border-[color:var(--app-accent-border)] bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]">
              <UserRound aria-hidden className="size-3.5" />
            </span>
            <span className="min-w-0 leading-tight">
              <span className="block text-[12.5px] font-semibold text-foreground">Profile</span>
              <span className="block text-[10.5px] text-muted-foreground">Vault &amp; workspace</span>
            </span>
          </span>
          <ChevronUp
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              profileMenuOpen && "rotate-180",
            )}
          />
        </button>
      </div>
    </div>
  );
}

function SidebarRow({
  icon: Icon,
  label,
  active,
  onClick,
}: {
  icon: ElementType;
  label: string;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      onClick={onClick}
      className={cn(
        "flex min-h-8 w-full items-center gap-2.5 rounded-[9px] px-2.5 text-left text-[13.5px] leading-5 transition-colors hover:bg-[color:var(--one-chat-row-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]",
        active && "bg-[color:var(--app-accent-tint)] font-medium text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]",
      )}
    >
      <Icon aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0">{label}</span>
    </button>
  );
}

function PopoverMenuRow({
  icon: Icon,
  label,
  active,
  onClick,
}: {
  icon: ElementType;
  label: string;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={cn(
        "flex min-h-7 w-full items-center gap-2 rounded-[8px] px-2.5 py-1 text-left text-[12.5px] text-foreground transition-colors hover:bg-[color:var(--one-chat-row-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]",
        active && "bg-[color:var(--one-chat-row-active)] font-medium",
      )}
    >
      <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span>{label}</span>
    </button>
  );
}
