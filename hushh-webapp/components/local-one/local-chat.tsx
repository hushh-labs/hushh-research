// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent } from "react";
import { usePathname } from "next/navigation";

import { AgentPromptSuggestions } from "@/components/agent/agent-welcome-panel";
import { CHAT_JUMP_CLASSNAME, OneChatTimeSeparator } from "@/components/agent/chat-message-styles";
import type { OneChatReplyMessageDetail } from "@/components/agent/workspace/message-action-bar";
import { useExchangeDeleteReview } from "@/components/agent/workspace/use-exchange-delete-review";
import { ConversationComposer } from "@/components/app-ui/conversation-composer";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { ArrowBendUpLeft, ChevronDown, Menu, Plus, StopSquare, X } from "@/components/icons";
import { LocalFilesSheet } from "@/components/local-one/local-files-sheet";
import { FileChip, LocalMessage } from "@/components/local-one/local-message";
import { LocalPage } from "@/components/local-one/local-page";
import { LocalPlansSheet } from "@/components/local-one/local-plans-sheet";
import { LocalSidebar } from "@/components/local-one/local-sidebar";
import { readAttachment, READABLE_FILES } from "@/components/local-one/read-attachment";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { computeChatTimeSeparators } from "@/lib/agent/chat-time-separators";
import { shouldCaptureLargePaste } from "@/lib/agent/large-text-attachment";
import { LOCAL_ATTACHMENTS_MAX } from "@/lib/desktop/agent";
import type {
  LocalAgentBridge,
  LocalAttachment,
  LocalChatMessage,
  LocalChatSummary,
  LocalRating,
} from "@/lib/desktop/agent";
import { LOCAL_PAGES, localPageOf, openLocalPage } from "@/lib/desktop/local-pages";
import { buildReplyExcerpt, formatReplyDraftText } from "@/lib/services/agent-chat-message-actions";
import { snapshotVaultUnlockGeneration } from "@/lib/vault/session-epoch";
import { Button } from "@hushh/morphy/ui/morphy";

const MESSAGE_MAX = 8_000;
/** Room for the quoted line above a reply. */
const QUOTE_MAX = 240;
const NEAR_END = 120;
const STARTERS = [
  "What can you do without the internet?",
  "Help me plan my week",
  "Help me write a message",
  "What is on my task list?",
];

/** The chats on this computer. The agent keeps them, so this only shows what it says. */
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
  const [messages, setMessages] = useState<LocalChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [attached, setAttached] = useState<LocalAttachment[]>([]);
  const [reading, setReading] = useState(false);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState("");
  const [filesOpen, setFilesOpen] = useState(false);
  const [plansOpen, setPlansOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [replyTo, setReplyTo] = useState<OneChatReplyMessageDetail | null>(null);
  const [away, setAway] = useState(false);
  const page = localPageOf(usePathname()) ?? "chat";
  const editor = useRef<HTMLTextAreaElement>(null);
  const goal = useRef<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const shown = useRef<string | undefined>(undefined);
  const running = messages.some(({ status }) => status === "running");

  const show = useCallback((id: string | undefined, next: LocalChatMessage[]) => {
    shown.current = id;
    setChatId(id);
    setMessages(next);
    setReplyTo(null);
    setAway(false);
  }, []);

  const open = useCallback(
    async (id: string, messageId?: string | null) => {
      shown.current = id;
      goal.current = messageId ?? null;
      const next = await agent.openChat(id);
      if (shown.current === id) show(id, next);
    },
    [agent, show],
  );

  useEffect(() => {
    void agent.listChats().then((found) => {
      setChats(found);
      if (found[0] && !shown.current) void open(found[0].id);
    });
    const offNotice = agent.onNotice(() => void agent.listChats().then(setChats));
    const offMessage = agent.onMessage((message) => {
      if (message.chatId !== shown.current) return;
      setMessages((now) => now.map((old) => (old.id === message.id ? message : old)));
    });
    return () => {
      offNotice();
      offMessage();
    };
  }, [agent, open]);

  useEffect(() => {
    const box = list.current;
    const found = goal.current && box?.querySelector(`[data-message-id="${CSS.escape(goal.current)}"]`);
    if (found) {
      goal.current = null;
      found.scrollIntoView({ block: "center" });
      return;
    }
    if (box && box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_END)
      end.current?.scrollIntoView({ block: "end" });
  }, [messages]);

  async function attach(files: Iterable<File>) {
    setProblem("");
    setReading(true);
    const added = [...attached];
    for (const file of files) {
      const room = LOCAL_ATTACHMENTS_MAX - added.reduce((sum, { text }) => sum + text.length, 0);
      try {
        added.push(await readAttachment(file, room));
      } catch (error) {
        setProblem((error as Error).message);
      }
    }
    setAttached(added);
    setReading(false);
  }

  function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const text = event.clipboardData.getData("text/plain");
    const files = shouldCaptureLargePaste(text)
      ? [new File([text], "Pasted text.txt", { type: "text/plain" })]
      : [...event.clipboardData.files];
    if (!files.length) return;
    event.preventDefault();
    void attach(files);
  }

  const toEnd = () => requestAnimationFrame(() => end.current?.scrollIntoView({ block: "end" }));

  /** Shows what the agent added, unless another chat was opened meanwhile. */
  async function add(work: () => Promise<LocalChatMessage[]>, replaced = 0): Promise<boolean> {
    if (sending) return false;
    const from = shown.current;
    setSending(true);
    setProblem("");
    try {
      if (running) await agent.stop();
      const added = await work();
      if (shown.current === from) {
        shown.current = added[0]?.chatId;
        setChatId(shown.current);
        setMessages((now) => [...now.slice(0, now.length - replaced), ...added]);
        toEnd();
      }
      setChats(await agent.listChats());
      return true;
    } catch (error) {
      setProblem(
        String(error).includes("AGENT_BUSY")
          ? "One is still answering in another chat."
          : "That wasn't sent. Try again.",
      );
      return false;
    } finally {
      setSending(false);
    }
  }

  async function send(text: string, files: LocalAttachment[] = []) {
    if (!text.trim() && !files.length) return;
    await add(() => agent.send(text, chatId, files));
  }

  async function sendDraft() {
    if (!draft.trim() && !attached.length) return;
    const text = replyTo ? formatReplyDraftText(replyTo, draft) : draft;
    if (!(await add(() => agent.send(text, chatId, attached)))) return;
    setDraft("");
    setAttached([]);
    setReplyTo(null);
  }

  async function change(work: Promise<void>) {
    setProblem("");
    try {
      await work;
    } catch {
      setProblem("That wasn't saved. Try again.");
    }
    setChats(await agent.listChats());
  }

  async function remove(id: string) {
    await change(agent.deleteChat(id));
    if (shown.current === id) show(undefined, []);
  }

  async function removeExchange(messageId: string) {
    const id = shown.current;
    await change(agent.deleteExchange(messageId));
    if (!id || shown.current !== id) return;
    const left = await agent.openChat(id);
    if (shown.current === id) show(left.length ? id : undefined, left);
  }

  const { requestDeleteExchange, deleteExchangeDialog } = useExchangeDeleteReview({
    ownerId: "local",
    conversationId: chatId ?? null,
    unlockGeneration: snapshotVaultUnlockGeneration(),
    pathname: LOCAL_PAGES.chat,
    active: page === "chat",
    isCurrent: () => true,
    onDelete: (messageId) => void removeExchange(messageId),
  });

  const actions = {
    onReply: (detail: OneChatReplyMessageDetail) => {
      setReplyTo(detail);
      requestAnimationFrame(() => editor.current?.focus({ preventScroll: true }));
    },
    onDelete: requestDeleteExchange,
    onRate: (messageId: string, rating: LocalRating) => {
      setMessages((now) => now.map((old) => (old.id === messageId ? { ...old, rating } : old)));
      void change(agent.rateReply(messageId, rating));
    },
  };

  const separators = useMemo(
    () =>
      computeChatTimeSeparators(
        messages.map(({ id, createdAt }) => ({ id, atMs: Date.parse(createdAt) })),
      ),
    [messages],
  );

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
          show(undefined, []);
          openLocalPage("chat");
        })}
        onOpenChat={(id, messageId) =>
          go(() => {
            void open(id, messageId);
            openLocalPage("chat");
          })()
        }
        onRenameChat={(id, title) => change(agent.renameChat(id, title))}
        onDeleteChat={remove}
        onTasks={go(() => setPlansOpen(true))}
        onFiles={go(() => setFilesOpen(true))}
        onChangeModel={onChangeModel}
        onLock={onLock}
      />
    );
  };
  const hasDraft = Boolean(draft.trim() || attached.length);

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

      <main
        data-one-chat-surface
        className="flex min-w-0 flex-1 flex-col"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          if (page === "chat") void attach([...event.dataTransfer.files]);
        }}
      >
        <div className="p-2 md:hidden">
          <Button variant="muted" size="icon" aria-label="Menu" onClick={() => setMenuOpen(true)}>
            <Menu aria-hidden className="size-5" />
          </Button>
        </div>
        {page === "chat" ? (
          <>
            <div
              ref={list}
              className="min-h-0 flex-1 overflow-y-auto px-4 py-6"
              onScroll={({ currentTarget: box }) =>
                setAway(box.scrollHeight - box.scrollTop - box.clientHeight >= NEAR_END)
              }
            >
              <div className="mx-auto flex max-w-2xl flex-col gap-5">
                {messages.map((message, index) => {
                  const separator = separators.get(message.id);
                  const last = index === messages.length - 1 && !running;
                  return (
                    <Fragment key={message.id}>
                      {separator ? (
                        <OneChatTimeSeparator
                          dateTime={separator.dateTime}
                          label={separator.text}
                          accessibleLabel={separator.accessibleLabel}
                        />
                      ) : null}
                      <LocalMessage
                        message={message}
                        actions={actions}
                        onIntent={(intent) => agent.cardAction(message.id, intent)}
                        onRetry={
                          last
                            ? () =>
                                void send(
                                  messages[index - 1]?.text ?? "",
                                  messages[index - 1]?.attachments,
                                )
                            : undefined
                        }
                        onRegenerate={
                          last && message.status === "done" && !message.cards.length
                            ? () => void add(() => agent.regenerate(message.id), 2)
                            : undefined
                        }
                      />
                    </Fragment>
                  );
                })}
                {messages.length ? null : (
                  <div className="space-y-2 py-16">
                    <h1 className="text-2xl font-semibold tracking-tight">What can I do for you?</h1>
                    <p className="text-[15px] leading-6 text-muted-foreground">
                      I run on this computer, without the internet. I can remember things, keep your
                      tasks and find what you told me before.
                    </p>
                    <AgentPromptSuggestions
                      prompts={STARTERS}
                      disabled={sending}
                      onPromptSelect={(prompt) => void send(prompt)}
                    />
                  </div>
                )}
                <div ref={end} />
              </div>
            </div>
            <div className="relative mx-auto w-full max-w-2xl px-4 pb-4">
              {away ? (
                <div className="pointer-events-none absolute inset-x-0 bottom-full flex justify-center pb-3">
                  <button
                    type="button"
                    className={CHAT_JUMP_CLASSNAME}
                    aria-label="Jump to latest"
                    onClick={toEnd}
                  >
                    <span className="hidden sm:inline">Jump to latest</span>
                    <ChevronDown aria-hidden className="size-4" />
                  </button>
                </div>
              ) : null}
              {problem ? (
                <p role="alert" className="pb-2 text-sm text-destructive">
                  {problem}
                </p>
              ) : null}
              {attached.length ? (
                <ul className="flex flex-wrap gap-2 pb-2">
                  {attached.map((file, index) => (
                    <FileChip
                      key={`${index}${file.name}`}
                      file={file}
                      onRemove={() => setAttached(attached.filter((other) => other !== file))}
                    />
                  ))}
                </ul>
              ) : null}
              {replyTo ? (
                <div
                  role="status"
                  className="mb-2 flex items-center gap-2.5 rounded-[14px] border border-border/60 bg-foreground/5 px-3 py-2 text-sm"
                >
                  <ArrowBendUpLeft aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">Replying to {replyTo.role === "user" ? "You" : "One"}</p>
                    <p className="text-muted-foreground [overflow-wrap:anywhere]">
                      {buildReplyExcerpt(replyTo.text)}
                    </p>
                  </div>
                  <button
                    type="button"
                    aria-label="Cancel reply"
                    onClick={() => setReplyTo(null)}
                    className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-foreground/10"
                  >
                    <X aria-hidden className="size-4" />
                  </button>
                </div>
              ) : null}
              <input
                ref={picker}
                type="file"
                multiple
                hidden
                accept={READABLE_FILES}
                onChange={(event) => {
                  void attach([...(event.target.files ?? [])]);
                  event.target.value = "";
                }}
              />
              <ConversationComposer
                value={draft}
                onChange={setDraft}
                onSend={() => void sendDraft()}
                onPaste={paste}
                maxLength={MESSAGE_MAX - (replyTo ? QUOTE_MAX : 0)}
                editorRef={editor}
                label="Message One"
                placeholder="Message One"
                sendDisabled={!hasDraft || sending || reading}
                leadingAction={
                  <ShellActionSurface
                    type="button"
                    className="size-11"
                    aria-label="Add files"
                    onClick={() => picker.current?.click()}
                  >
                    <Plus aria-hidden className="size-5" />
                  </ShellActionSurface>
                }
                showSend={!running || hasDraft}
                emptyAction={
                  <ShellActionSurface
                    type="button"
                    variant="accent"
                    className="size-11"
                    aria-label="Stop"
                    onClick={() => void agent.stop()}
                  >
                    <StopSquare aria-hidden className="size-5" />
                  </ShellActionSurface>
                }
              />
            </div>
          </>
        ) : (
          <LocalPage name={page} />
        )}
      </main>
      {deleteExchangeDialog}
      <LocalPlansSheet agent={agent} open={plansOpen} onOpenChange={setPlansOpen} />
      <LocalFilesSheet agent={agent} open={filesOpen} onOpenChange={setFilesOpen} />
    </div>
  );
}
