// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";

import { LocalBackupDialog } from "@/components/local-one/local-backup-dialog";
import { LocalConversation } from "@/components/local-one/local-conversation";
import type { LocalConversationHandle } from "@/components/local-one/local-conversation";
import { type FilesTab, LocalPage } from "@/components/local-one/local-page";
import type { PersonalDrafts } from "@/components/local-one/local-personal-files";
import { LocalPlansSheet } from "@/components/local-one/local-plans-sheet";
import { LocalShell } from "@/components/local-one/local-shell";
import { LocalSidebar } from "@/components/local-one/local-sidebar";
import { LocalToolsSheet } from "@/components/local-one/local-tools-sheet";
import type { LocalAgentBridge, LocalChatSummary } from "@/lib/desktop/agent";
import { localPageOf, openLocalPage } from "@/lib/desktop/local-pages";
import { takePendingLocalChatId } from "@/lib/desktop/local-principal";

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
  const [filesTab, setFilesTab] = useState<FilesTab>("files");
  const [plansOpen, setPlansOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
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
      const target = requested ? found.find((chat) => chat.id === requested) : undefined;
      if (target) void conversation.current?.openChat(target.id);
      else void conversation.current?.openLast(found);
    });
    return agent.onNotice(() => void readChats());
  }, [agent, readChats]);

  async function change(work: Promise<void>) {
    await work.finally(refresh);
  }

  function openFiles(tab: FilesTab) {
    setFilesTab(tab);
    if (page !== "files") openLocalPage("files");
  }

  const sidebar = (close?: () => void, toggle?: () => void) => {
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
        onToggleSidebar={close ?? toggle}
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
        onFiles={go(() => openFiles("files"))}
        onChangeModel={onChangeModel}
        onBackUp={go(() => setBackupOpen(true))}
        onLock={() => void conversation.current?.keepDraft().finally(onLock)}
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
          onChangeModel={onChangeModel}
          onVoiceSetUp={() => setToolsOpen(true)}
        />
        {page === "chat" ? null : (
          <LocalPage
            name={page}
            agent={agent}
            onAsk={(prompt) => {
              openLocalPage("chat");
              void conversation.current?.ask(prompt);
            }}
            onAttach={(file) => {
              openLocalPage("chat");
              conversation.current?.attach(file);
            }}
            onFiles={openFiles}
            filesTab={filesTab}
            onTasks={() => setPlansOpen(true)}
            drafts={drafts}
            onDrafts={setDrafts}
          />
        )}
      </main>
      <LocalBackupDialog open={backupOpen} onOpenChange={setBackupOpen} />
      <LocalPlansSheet agent={agent} open={plansOpen} onOpenChange={setPlansOpen} />
      <LocalToolsSheet
        agent={agent}
        voice={window.__HUSHH_DESKTOP__?.voice}
        open={toolsOpen}
        onOpenChange={setToolsOpen}
      />
    </LocalShell>
  );
}
