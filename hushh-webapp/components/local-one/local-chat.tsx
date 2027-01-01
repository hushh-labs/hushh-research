// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";

import { LocalBackupDialog } from "@/components/local-one/local-backup-dialog";
import { LocalConversation } from "@/components/local-one/local-conversation";
import type { LocalConversationHandle } from "@/components/local-one/local-conversation";
import { LocalPage } from "@/components/local-one/local-page";
import type { PersonalDrafts } from "@/components/local-one/local-personal-files";
import { LocalPlansSheet } from "@/components/local-one/local-plans-sheet";
import { LocalShell } from "@/components/local-one/local-shell";
import { LocalSidebar } from "@/components/local-one/local-sidebar";
import type { LocalAgentBridge, LocalChatSummary } from "@/lib/desktop/agent";
import { localPageOf, openLocalPage } from "@/lib/desktop/local-pages";
<<<<<<< HEAD
import { takePendingLocalChatId } from "@/lib/desktop/local-principal";
import { Button } from "@hushh/morphy/ui/morphy";
=======
>>>>>>> origin/feat/desktop-local-chat-files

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
    <LocalShell sidebar={sidebar}>
      <main data-one-chat-surface className="flex min-h-0 min-w-0 flex-1 flex-col">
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
            onFiles={() => openLocalPage("files")}
            onTasks={() => setPlansOpen(true)}
          />
        )}
      </main>
      <LocalBackupDialog open={backupOpen} onOpenChange={setBackupOpen} />
      <LocalPlansSheet agent={agent} open={plansOpen} onOpenChange={setPlansOpen} />
    </LocalShell>
  );
}
