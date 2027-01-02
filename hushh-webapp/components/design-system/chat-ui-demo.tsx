// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";

import { AgentCalendarEventCard } from "@/components/agent/agent-calendar-event-card";
import { AgentFollowUpSuggestions } from "@/components/agent/agent-follow-up-suggestions";
import {
  chatMessageWidth,
  OneChatBubble,
  OneChatTimeSeparator,
} from "@/components/agent/chat-message-styles";
import { MuseReplyBlocks } from "@/components/agent/workspace/muse-reply-blocks";
import { ConversationComposer } from "@/components/app-ui/conversation-composer";
import {
  AudioLines,
  ChevronDown,
  MoonIcon as Moon,
  PanelLeftOpenIcon as PanelLeftOpen,
  Plus,
  SunIcon as Sun,
} from "@/components/icons";
import { LocalSidebar } from "@/components/local-one/local-sidebar";
import type { LocalAgentBridge, LocalChatSummary } from "@/lib/desktop/agent";
import type { LocalPageName } from "@/lib/desktop/local-pages";

const DEMO_CHATS: LocalChatSummary[] = [
  { id: "c-bergen", title: "Trip itinerary to Bergen", updatedAt: "2026-12-31T16:40:00Z" },
  { id: "c-shadow", title: "Shadowboxing game prototype", updatedAt: "2026-12-31T15:20:00Z" },
  { id: "c-story", title: "Write a story of about 200 words about a lighthouse", updatedAt: "2026-12-31T14:10:00Z" },
  { id: "c-math", title: "What is 17 times 6?", updatedAt: "2026-12-31T13:05:00Z" },
  { id: "c-brainstorm", title: "Creative writing brainstorm", updatedAt: "2026-12-30T19:30:00Z" },
  { id: "c-python", title: "Python script optimization", updatedAt: "2026-12-30T17:15:00Z" },
  { id: "c-roadmap", title: "Marketing roadmap Q3", updatedAt: "2026-12-29T16:00:00Z" },
  { id: "c-standup", title: "Daily standup notes", updatedAt: "2026-12-29T09:15:00Z" },
  { id: "c-ux", title: "UI design feedback", updatedAt: "2026-12-28T18:45:00Z" },
  { id: "c-checklist", title: "Personal task checklist", updatedAt: "2026-12-28T11:00:00Z" },
];

const KODE_MARKDOWN = `Then stay inside. A few ideas:

1. **KODE**, the art museums
2. The aquarium

| PLACE | PRICE |
| --- | --- |
| KODE | 175 kr |

They are close together, so you stay dry.

**Shall I add one as a task?**`;

const RICH_MARKDOWN = `Here are the rest of the chat markdown blocks rendered in one reply:

\`\`\`bash
npm run desktop:test -- --suite tasks
\`\`\`

> [!NOTE]
> KODE closes at 17:00 on weekdays.

> Bring a jacket for the walk between buildings.

<details open>
<summary>Checked local calendar and weather</summary>
Rain forecast until 18:00. Free window from 14:00 to 16:30.
</details>

Tickets are listed on [kodebergen.no](https://kodebergen.no)[^1].

[^1]: KODE Bergen Visitor Information`;

const DEMO_MODELS = [
  { id: "astra-medium", name: "6.3 Astra", tier: "Medium" },
  { id: "gemma-4-e4b", name: "Gemma 4 E4B", tier: "Local" },
  { id: "gemma-4-12b", name: "Gemma 4 12B", tier: "Local" },
] as const;

function createMockBridge(chats: LocalChatSummary[]): LocalAgentBridge {
  return {
    listChats: async () => chats,
    openChat: async () => [],
    send: async () => [],
    stop: async () => {},
    retry: async () => [],
    regenerate: async () => [],
    renameChat: async () => {},
    deleteChat: async () => {},
    deleteMessage: async () => {},
    rateMessage: async () => {},
    searchChats: async (query: string) => {
      const q = query.trim().toLowerCase();
      return chats
        .filter((chat) => chat.title.toLowerCase().includes(q))
        .map((chat) => ({
          chatId: chat.id,
          chatTitle: chat.title,
          messageId: `${chat.id}-m1`,
          snippet: chat.title,
          updatedAt: chat.updatedAt,
        }));
    },
    onMessage: () => () => {},
    onNotice: () => () => {},
    runCardIntent: async () => {},
    listTasks: async () => [],
    createTask: async () => ({ id: "t1", title: "", done: false, createdAt: "" }),
    updateTask: async () => {},
    deleteTask: async () => {},
    listSchedules: async () => [],
    deleteSchedule: async () => {},
    readPersonalFiles: async () => ({}),
    writePersonalFile: async () => {},
    readFeed: async () => ({ ideas: [], generatedAt: null }),
    refreshFeed: async () => ({ ideas: [], generatedAt: null }),
    listFiles: async () => [],
    readFile: async () => "",
    saveFile: async () => ({ id: "f1", name: "", folderId: null, size: 0, updatedAt: "" }),
    deleteFile: async () => {},
    restoreFile: async () => {},
    listFolders: async () => [],
    createFolder: async () => ({ id: "dir1", name: "" }),
    moveFile: async () => {},
    readPicture: async () => "",
    exportBackup: async () => ({ path: "" }),
    restoreBackup: async () => ({ restored: 0 }),
  } as unknown as LocalAgentBridge;
}

export function ChatUiDemo() {
  const [mounted, setMounted] = useState(false);
  const [dark, setDark] = useState(false);
  useEffect(() => {
    setMounted(true);
    setDark(document.documentElement.classList.contains("dark"));
  }, []);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [page, setPage] = useState<LocalPageName>("chat");
  const [chats, setChats] = useState<LocalChatSummary[]>(DEMO_CHATS);
  const [activeChatId, setActiveChatId] = useState<string>("c-bergen");
  const [selectedFollowUp, setSelectedFollowUp] = useState<string | null>(null);
  const [calendarVisible, setCalendarVisible] = useState(true);
  const [draft, setDraft] = useState("");
  const [extraMessages, setExtraMessages] = useState<Array<{ id: string; role: "user" | "assistant"; text: string }>>([]);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [selectedModel, setSelectedModel] = useState<(typeof DEMO_MODELS)[number]>(DEMO_MODELS[0]);
  const [statusNote, setStatusNote] = useState<string>("Local vault unlocked");

  const bridge = useMemo(() => createMockBridge(chats), [chats]);

  const calendarEvents = useMemo(() => {
    const now = Date.now();
    return [
      {
        id: "evt-kode",
        title: "KODE Bergen Art Museum",
        start: { dateTime: new Date(now + 45 * 60_000).toISOString() },
        end: { dateTime: new Date(now + 135 * 60_000).toISOString() },
        status: "confirmed" as const,
      },
      {
        id: "evt-bryggen",
        title: "Dinner at Bryggen",
        start: { dateTime: new Date(now + 4 * 3600_000).toISOString() },
        end: { dateTime: new Date(now + 5 * 3600_000).toISOString() },
        status: "confirmed" as const,
      },
    ];
  }, []);

  const toggleTheme = () => {
    const next = !dark;
    setDark(next);
    if (typeof document !== "undefined") {
      document.documentElement.classList.toggle("dark", next);
    }
  };

  const handleSend = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    setDraft("");
    setExtraMessages((prev) => [
      ...prev,
      { id: `u-${Date.now()}`, role: "user", text: trimmed },
      {
        id: `a-${Date.now() + 1}`,
        role: "assistant",
        text: `Got it. Using **${selectedModel.name} ${selectedModel.tier}** in this live UI demo.`,
      },
    ]);
  };

  const demoView = (
    <div
      data-chat-ui-demo
      className={
        dark
          ? "dark fixed inset-0 z-[9999] flex h-dvh min-h-0 bg-background text-foreground"
          : "fixed inset-0 z-[9999] flex h-dvh min-h-0 bg-background text-foreground"
      }
    >
      {sidebarOpen ? (
        <div className="hidden w-64 shrink-0 border-r border-border/60 md:block">
          <LocalSidebar
            agent={bridge}
            chats={chats}
            chatId={activeChatId}
            page={page}
            onPage={(next) => {
              setPage(next);
              setStatusNote(`Opened ${next}`);
            }}
            onToggleSidebar={() => setSidebarOpen(false)}
            onNewChat={() => {
              setExtraMessages([]);
              setSelectedFollowUp(null);
              setStatusNote("Started new chat");
            }}
            onOpenChat={(id) => {
              setActiveChatId(id);
              setPage("chat");
            }}
            onRenameChat={async (id, title) => {
              setChats((prev) => prev.map((c) => (c.id === id ? { ...c, title } : c)));
            }}
            onDeleteChat={async (id) => {
              setChats((prev) => prev.filter((c) => c.id !== id));
            }}
            onProfile={() => setStatusNote("Opened Profile & Settings")}
            onTasks={() => setStatusNote("Opened Tasks")}
            onFiles={() => setStatusNote("Opened Your files")}
            onTools={() => setStatusNote("Opened Search and voice")}
            onChangeModel={() => setModelMenuOpen(true)}
            onBackUp={() => setStatusNote("Opened Back up")}
            onLock={() => setStatusNote("Vault lock clicked")}
          />
        </div>
      ) : null}

      <main data-one-chat-surface className="relative flex min-w-0 flex-1 flex-col bg-[#f8f9fb] dark:bg-[#0e1014]">
        <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-center justify-between px-4 py-3">
          <div className="pointer-events-auto flex items-center gap-2">
            {!sidebarOpen ? (
              <button
                type="button"
                onClick={() => setSidebarOpen(true)}
                aria-label="Open sidebar"
                className="grid size-8 place-items-center rounded-[8px] border border-border/60 bg-[color:var(--app-card-surface-default-solid,var(--background))] text-muted-foreground transition-colors hover:text-foreground"
              >
                <PanelLeftOpen aria-hidden className="size-4" />
              </button>
            ) : null}
          </div>
          <div className="pointer-events-auto flex items-center gap-2">
            {statusNote !== "Local vault unlocked" ? (
              <span className="rounded-full border border-border/70 bg-[color:var(--app-card-surface-default-solid,var(--background))] px-2.5 py-1 text-[11.5px] text-muted-foreground shadow-xs">
                {statusNote}
              </span>
            ) : null}
            <button
              type="button"
              onClick={toggleTheme}
              data-testid="demo-theme-toggle"
              className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border/70 bg-[color:var(--app-card-surface-default-solid,var(--background))] px-3 text-xs font-medium text-foreground shadow-xs transition-colors hover:bg-foreground/[0.04]"
            >
              {dark ? <Sun aria-hidden className="size-3.5" /> : <Moon aria-hidden className="size-3.5" />}
              <span>{dark ? "Light" : "Dark"}</span>
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-4 pb-6 pt-12 sm:px-6">
          <div className="mx-auto flex w-full max-w-[44rem] flex-col gap-5">
            <OneChatTimeSeparator label="Today, 4:40 PM" />

            {/* Turn 1: User */}
            <div className="flex justify-end">
              <div className={chatMessageWidth(true)}>
                <OneChatBubble tone="user">
                  It&apos;s pouring in Bergen this afternoon. What should I do indoors?
                </OneChatBubble>
              </div>
            </div>

            {/* Turn 1: Assistant (KODE table + list + bold prompt + embedded action pills) */}
            <div className={chatMessageWidth(false)}>
              <MuseReplyBlocks
                oneBubble
                text={KODE_MARKDOWN}
                messageId="demo-m1"
                conversationId={activeChatId}
                isStreaming={false}
                showCursor={false}
                showBlockMenus
                footer={
                  <AgentFollowUpSuggestions
                    suggestions={["+ Add KODE to tasks", "+ Add Aquarium to tasks"]}
                    selectedSuggestion={selectedFollowUp}
                    onSelect={(prompt) => {
                      setSelectedFollowUp(prompt);
                      setStatusNote(`Added: ${prompt}`);
                    }}
                  />
                }
              />
            </div>

            {/* Inline Calendar Card */}
            {calendarVisible ? (
              <div className="max-w-[32rem]">
                <AgentCalendarEventCard
                  events={calendarEvents}
                  onDismiss={() => setCalendarVisible(false)}
                />
              </div>
            ) : null}

            {/* Turn 2: Rich Markdown blocks */}
            <div className="flex justify-end">
              <div className={chatMessageWidth(true)}>
                <OneChatBubble tone="user">
                  Show me code, callouts, quotes, collapsible details, and sources too.
                </OneChatBubble>
              </div>
            </div>

            <div className={chatMessageWidth(false)}>
              <MuseReplyBlocks
                oneBubble
                text={RICH_MARKDOWN}
                messageId="demo-m2"
                conversationId={activeChatId}
                isStreaming={false}
                showCursor={false}
                showBlockMenus
              />
            </div>

            {/* Live user-sent messages */}
            {extraMessages.map((msg) =>
              msg.role === "user" ? (
                <div key={msg.id} className="flex justify-end">
                  <div className={chatMessageWidth(true)}>
                    <OneChatBubble tone="user">{msg.text}</OneChatBubble>
                  </div>
                </div>
              ) : (
                <div key={msg.id} className={chatMessageWidth(false)}>
                  <MuseReplyBlocks
                    oneBubble
                    text={msg.text}
                    messageId={msg.id}
                    conversationId={activeChatId}
                    isStreaming={false}
                    showCursor={false}
                    showBlockMenus={false}
                  />
                </div>
              ),
            )}
          </div>
        </div>

        {/* Bottom Unified Composer Pill with Inline Model Switcher + Voice Waveform */}
        <div className="shrink-0 px-4 pb-5 pt-2 sm:px-6">
          <div className="relative mx-auto w-full max-w-[44rem]">
            {modelMenuOpen ? (
              <div
                role="listbox"
                aria-label="Choose model"
                className="absolute bottom-16 right-12 z-20 w-56 rounded-[14px] border border-border/80 bg-[color:var(--app-card-surface-default-solid,var(--background))] p-1.5 shadow-lg"
              >
                {DEMO_MODELS.map((m) => {
                  const active = m.id === selectedModel.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => {
                        setSelectedModel(m);
                        setModelMenuOpen(false);
                        setStatusNote(`Model: ${m.name} ${m.tier}`);
                      }}
                      className={`flex w-full items-center justify-between rounded-[8px] px-2.5 py-2 text-left text-xs font-medium transition-colors ${
                        active
                          ? "bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]"
                          : "text-foreground hover:bg-foreground/[0.05]"
                      }`}
                    >
                      <span>{m.name}</span>
                      <span className="text-muted-foreground">{m.tier}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            <ConversationComposer
              variant="pill"
              value={draft}
              onChange={setDraft}
              onSend={handleSend}
              maxLength={4000}
              label="Message One"
              placeholder="Message One"
              sendDisabled={!draft.trim()}
              leadingAction={
                <button
                  type="button"
                  aria-label="Add files"
                  onClick={() => setStatusNote("Add files clicked")}
                  className="grid size-9 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
                >
                  <Plus aria-hidden className="size-4" />
                </button>
              }
              trailingAction={
                <>
                  <button
                    type="button"
                    data-testid="inline-model-switcher"
                    onClick={() => setModelMenuOpen((open) => !open)}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-[color:color-mix(in_oklab,var(--foreground)_11%,transparent)] bg-[color:color-mix(in_oklab,var(--foreground)_3.5%,var(--background))] px-3 text-[12.5px] font-medium text-foreground transition-colors hover:bg-foreground/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
                  >
                    <span>{selectedModel.name}</span>
                    <span className="text-muted-foreground">{selectedModel.tier}</span>
                    <ChevronDown aria-hidden className="size-3.5 text-muted-foreground" />
                  </button>
                  <button
                    type="button"
                    aria-label="Voice"
                    onClick={() => setStatusNote("Voice input clicked")}
                    className="grid size-9 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
                  >
                    <AudioLines aria-hidden className="size-4" />
                  </button>
                </>
              }
            />
          </div>
        </div>
      </main>
    </div>
  );

  if (mounted && typeof document !== "undefined") {
    return createPortal(demoView, document.body);
  }
  return demoView;
}
