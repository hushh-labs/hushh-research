// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { usePathname } from "next/navigation";

import { Menu, PanelLeftOpenIcon } from "@/components/icons";
import { LocalBackupDialog } from "@/components/local-one/local-backup-dialog";
import { LocalConversation } from "@/components/local-one/local-conversation";
import type { LocalConversationHandle } from "@/components/local-one/local-conversation";
import { LocalPage } from "@/components/local-one/local-page";
import type { PersonalDrafts } from "@/components/local-one/local-personal-files";
import { LocalPlansSheet } from "@/components/local-one/local-plans-sheet";
import { LocalSidebar } from "@/components/local-one/local-sidebar";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import type { LocalAgentBridge, LocalChatSummary } from "@/lib/desktop/agent";
import { localPageOf, openLocalPage } from "@/lib/desktop/local-pages";
import { Button } from "@hushh/morphy/ui/morphy";

/** One on this computer: the sidebar, and the chat or page beside it. */
export function LocalChat({
  agent,
  onChangeModel,
  onLock,
}: {
  agent: LocalAgentBridge;
  onChangeModel: () => void;
  onLock: () => void;
}) {
  const [chats, setChats] = useState<LocalChatSummary[]>();
  const [chatId, setChatId] = useState<string>();
  const [drafts, setDrafts] = useState<PersonalDrafts>({});
  const [backupOpen, setBackupOpen] = useState(false);
  const [plansOpen, setPlansOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const page = localPageOf(usePathname()) ?? "chat";
  const conversation = useRef<LocalConversationHandle>(null);

  const readChats = useCallback(async () => {
    const found = await agent.listChats();
    setChats(found);
    return found;
  }, [agent]);
  const refresh = useCallback(async () => void (await readChats()), [readChats]);

  useEffect(() => {
    void readChats().then(([newest]) => newest && conversation.current?.openChat(newest.id));
    return agent.onNotice(() => void readChats());
  }, [agent, readChats]);

  async function change(work: Promise<void>) {
    await work.finally(refresh);
  }

  const sidebar = (close?: () => void) => {
    const go = (work: () => void) => () => {
      work();
      close?.();
    };
    return (
      <LocalSidebar
        agent={agent}
        chats={chats}
        chatId={chatId}
        page={page}
        onPage={(name) => go(() => openLocalPage(name))()}
        onToggleSidebar={close ?? (() => setSidebarOpen(false))}
        onNewChat={go(() => {
          conversation.current?.newChat();
          openLocalPage("chat");
        })}
        onOpenChat={(id, messageId) =>
          go(() => {
            void conversation.current?.openChat(id, messageId);
            openLocalPage("chat");
          })()
        }
        onRenameChat={(id, title) => change(agent.renameChat(id, title))}
        onDeleteChat={async (id) => {
          await change(agent.deleteChat(id));
          if (chatId === id) conversation.current?.newChat();
        }}
        onTasks={go(() => setPlansOpen(true))}
        onFiles={go(() => openLocalPage("files"))}
        onChangeModel={onChangeModel}
        onBackUp={go(() => setBackupOpen(true))}
        onLock={onLock}
      />
    );
  };

  return (
    <div className="flex h-dvh min-h-0 bg-background text-foreground">
      <SidePanels sidebar={sidebar} desktopOpen={sidebarOpen} open={menuOpen} onOpenChange={setMenuOpen} />

      <main data-one-chat-surface className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-2 p-2">
          <div className="md:hidden">
            <Button variant="muted" size="icon" aria-label="Menu" onClick={() => setMenuOpen(true)}>
              <Menu aria-hidden className="size-5" />
            </Button>
          </div>
          {!sidebarOpen ? (
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              aria-label="Open sidebar"
              title="Open sidebar"
              className="hidden size-8 place-items-center rounded-[8px] text-muted-foreground transition-colors hover:bg-[color:var(--one-chat-row-hover)] hover:text-foreground md:grid"
            >
              <PanelLeftOpenIcon aria-hidden className="size-4" />
            </button>
          ) : null}
        </div>
        <LocalConversation
          ref={conversation}
          agent={agent}
          active={page === "chat"}
          onChat={setChatId}
          onChanged={refresh}
          onChangeModel={onChangeModel}
        />
        {page === "chat" ? null : (
          <LocalPage
            name={page}
            agent={agent}
            onAsk={(prompt) => {
              openLocalPage("chat");
              conversation.current?.ask(prompt);
            }}
            onAttach={(file) => {
              openLocalPage("chat");
              conversation.current?.attach(file);
            }}
            drafts={drafts}
            onDrafts={setDrafts}
          />
        )}
      </main>
      <LocalBackupDialog open={backupOpen} onOpenChange={setBackupOpen} />
      <LocalPlansSheet agent={agent} open={plansOpen} onOpenChange={setPlansOpen} />
    </div>
  );
}

/** The sidebar beside the page, and as a menu in a narrow window. */
function SidePanels({
  sidebar,
  desktopOpen,
  open,
  onOpenChange,
}: {
  sidebar: (close?: () => void) => ReactNode;
  desktopOpen: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  // A wider window shows the sidebar beside the page again, so the one over it must not stay behind.
  useEffect(() => {
    const wide = window.matchMedia("(min-width: 768px)");
    const onChange = () => onOpenChange(false);
    wide.addEventListener("change", onChange);
    return () => wide.removeEventListener("change", onChange);
  }, [onOpenChange]);

  return (
    <>
      {desktopOpen ? (
        <div className="hidden w-56 shrink-0 border-r border-border/60 md:block">{sidebar()}</div>
      ) : null}
      <Sheet open={open} onOpenChange={onOpenChange}>
        {/* The same panel as beside the page: as wide, with square corners. */}
        <SheetContent
          side="left"
          showCloseButton={false}
          className="w-56 gap-0 rounded-none border-border/60 p-0 md:hidden"
        >
          <SheetTitle className="sr-only">Menu</SheetTitle>
          <SheetDescription className="sr-only">Pages, chats and files</SheetDescription>
          {sidebar(() => onOpenChange(false))}
        </SheetContent>
      </Sheet>
    </>
  );
}
