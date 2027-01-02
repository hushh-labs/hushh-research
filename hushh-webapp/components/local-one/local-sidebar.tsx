// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useMemo, useRef } from "react";
import type { ElementType } from "react";

import { AgentHistorySidebar } from "@/components/agent/agent-history-sidebar";
import { ClipboardList, Cpu, Download, FileText, Globe, Lock } from "@/components/icons";
import { BOTTOM_NAVIGATION_ICONS } from "@/components/icons/bottom-navigation-icons";
import { LOCAL_PAGE_TITLES } from "@/components/local-one/local-page";
import { LocalRelayControl } from "@/components/local-one/local-relay-control";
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

/** The pages of One, the web's chat list, and what belongs to this computer. */
export function LocalSidebar({
  agent,
  chats,
  chatId,
  page,
  onPage,
  onNewChat,
  onOpenChat,
  onRenameChat,
  onDeleteChat,
  onTasks,
  onFiles,
  onTools,
  onChangeModel,
  onBackUp,
  onLock,
}: {
  agent: LocalAgentBridge;
  /** Undefined until they are read. */
  chats: LocalChatSummary[] | undefined;
  chatId: string | undefined;
  page: LocalPageName;
  onPage: (page: LocalPageName) => void;
  onNewChat: () => void;
  onOpenChat: (chatId: string, messageId?: string | null) => void;
  onRenameChat: (chatId: string, title: string) => Promise<void>;
  onDeleteChat: (chatId: string) => Promise<void>;
  onTasks: () => void;
  onFiles: () => void;
  onTools: () => void;
  onChangeModel: () => void;
  onBackUp: () => void;
  onLock: () => void;
}) {
  const search = useLocalChatSearch(agent);
  const conversations = useMemo(() => (chats ?? []).map(asConversation), [chats]);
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
    <div ref={box} className="flex h-full min-h-0 flex-col" data-one-chat-surface>
      <nav aria-label="Pages" className="shrink-0 space-y-0.5 px-2.5 py-3">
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
        ownedOrigin="local"
        showOriginLabels
        activeConversationId={page === "chat" ? (chatId ?? null) : null}
        onCreateNew={onNewChat}
        onSelectConversation={onOpenChat}
        onSelectSearchResult={({ conversation, messageId }) => onOpenChat(conversation.id, messageId)}
        onRenameConversation={onRenameChat}
        onDeleteConversation={onDeleteChat}
      />
      <LocalRelayControl />
      <div className="grid shrink-0 gap-0.5 border-t border-[color:var(--one-chat-divider)] px-2.5 py-2 [@media(max-height:760px)]:grid-cols-[repeat(2,minmax(0,auto))] [@media(max-height:760px)]:px-1.5">
        <SidebarRow icon={ClipboardList} label="Tasks" small onClick={onTasks} />
        <SidebarRow icon={FileText} label="Your files" small active={page === "files"} onClick={onFiles} />
        <SidebarRow icon={Globe} label="Search and voice" small onClick={onTools} />
        <SidebarRow icon={Download} label="Back up" small onClick={onBackUp} />
        <SidebarRow icon={Cpu} label="Change model" small onClick={onChangeModel} />
        <SidebarRow icon={Lock} label="Lock" small onClick={onLock} />
      </div>
    </div>
  );
}

function SidebarRow({
  icon: Icon,
  label,
  active,
  small,
  onClick,
}: {
  icon: ElementType;
  label: string;
  active?: boolean;
  small?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      onClick={onClick}
      className={cn(
        "flex w-full items-center rounded-[12px] text-left hover:bg-[color:var(--one-chat-row-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]",
        small ? "min-h-8 gap-2 px-2.5 [@media(max-height:760px)]:gap-1.5 [@media(max-height:760px)]:px-1.5 text-one-caption text-[color:var(--one-chat-meta)]" : "min-h-9 gap-3 px-3 text-one-label",
        active && "bg-[color:var(--one-chat-row-active)] font-medium",
      )}
    >
      <Icon aria-hidden className={cn("shrink-0", small ? "size-4" : "size-[18px]")} />
      <span className="min-w-0">{label}</span>
    </button>
  );
}
