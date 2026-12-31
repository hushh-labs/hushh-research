// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";

import { Menu } from "@/components/icons";
import { LocalConversation } from "@/components/local-one/local-conversation";
import type { LocalConversationHandle } from "@/components/local-one/local-conversation";
import { LocalFilesSheet } from "@/components/local-one/local-files-sheet";
import { LocalPage } from "@/components/local-one/local-page";
import { LocalPlansSheet } from "@/components/local-one/local-plans-sheet";
import { LocalSidebar } from "@/components/local-one/local-sidebar";
import { LocalToolsSheet } from "@/components/local-one/local-tools-sheet";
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
  const [filesOpen, setFilesOpen] = useState(false);
  const [plansOpen, setPlansOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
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
        onNewChat={() => {
          conversation.current?.newChat();
          openLocalPage("chat");
          close?.();
        }}
        onOpenChat={(id, messageId) => {
          void conversation.current?.openChat(id, messageId);
          openLocalPage("chat");
          close?.();
        }}
        onRenameChat={(id, title) => change(agent.renameChat(id, title))}
        onDeleteChat={async (id) => {
          await change(agent.deleteChat(id));
          if (chatId === id) conversation.current?.newChat();
        }}
        onTasks={go(() => setPlansOpen(true))}
        onTools={go(() => setToolsOpen(true))}
        onFiles={go(() => setFilesOpen(true))}
        onChangeModel={onChangeModel}
        onLock={onLock}
      />
    );
  };

  return (
    <div className="flex h-dvh min-h-0 bg-background text-foreground">
      <div className="hidden w-64 shrink-0 border-r border-border/60 md:block">{sidebar()}</div>
      <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
        <SheetContent side="left" className="w-72 p-0 pt-12 md:hidden">
          <SheetTitle className="sr-only">Menu</SheetTitle>
          <SheetDescription className="sr-only">Pages, chats and files</SheetDescription>
          {sidebar(() => setMenuOpen(false))}
        </SheetContent>
      </Sheet>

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
          onVoiceSetUp={() => setToolsOpen(true)}
        />
        {page === "chat" ? null : <LocalPage name={page} />}
      </main>
      <LocalPlansSheet agent={agent} open={plansOpen} onOpenChange={setPlansOpen} />
      <LocalToolsSheet
        agent={agent}
        voice={window.__HUSHH_DESKTOP__?.voice}
        open={toolsOpen}
        onOpenChange={setToolsOpen}
      />
      <LocalFilesSheet agent={agent} open={filesOpen} onOpenChange={setFilesOpen} />
    </div>
  );
}
