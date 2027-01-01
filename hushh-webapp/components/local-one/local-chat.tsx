// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { usePathname } from "next/navigation";

import { Menu } from "@/components/icons";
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
import { takePendingLocalChatId } from "@/lib/desktop/local-principal";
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
  const page = localPageOf(usePathname()) ?? "chat";
  const conversation = useRef<LocalConversationHandle>(null);

  const readChats = useCallback(async () => {
    const found = await agent.listChats();
    setChats(found);
    return found;
  }, [agent]);
  const refresh = useCallback(async () => void (await readChats()), [readChats]);

  useEffect(() => {
    void readChats().then((found) => {
      const requested = takePendingLocalChatId();
      const target = (requested && found.find((chat) => chat.id === requested)) || found[0];
      if (target) void conversation.current?.openChat(target.id);
    });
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
    <div className="flex h-full min-h-0 bg-background text-foreground">
      <SidePanels sidebar={sidebar} open={menuOpen} onOpenChange={setMenuOpen} />

      <main data-one-chat-surface className="flex min-w-0 flex-1 flex-col">
        <div className="p-2 md:hidden">
          <Button variant="muted" size="icon" aria-label="Menu" onClick={() => setMenuOpen(true)}>
            <Menu aria-hidden className="size-5" />
          </Button>
        </div>
        <LocalConversation
          ref={conversation}
          agent={agent}
          active={page === "chat"}
          onChat={setChatId}
          onChanged={refresh}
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
  open,
  onOpenChange,
}: {
  sidebar: (close?: () => void) => ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <>
      <div className="hidden w-64 shrink-0 border-r border-border/60 md:block">{sidebar()}</div>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="left" className="w-72 p-0 pt-12 md:hidden">
          <SheetTitle className="sr-only">Menu</SheetTitle>
          <SheetDescription className="sr-only">Pages, chats and files</SheetDescription>
          {sidebar(() => onOpenChange(false))}
        </SheetContent>
      </Sheet>
    </>
  );
}
