// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ClipboardEvent } from "react";

import { A2uiSurfaceView } from "@/components/a2ui/a2ui-surface-view";
import { AgentMarkdown } from "@/components/agent/agent-markdown";
import { ChatCopyButton } from "@/components/agent/chat-copy-button";
import { chatMessageWidth, OneChatBubble } from "@/components/agent/chat-message-styles";
import { ConversationComposer } from "@/components/app-ui/conversation-composer";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { ClipboardList, Cpu, FileText, Lock, Menu, Plus, StopSquare, Trash2, X } from "@/components/icons";
import { LocalFilesSheet } from "@/components/local-one/local-files-sheet";
import { LocalPlansSheet } from "@/components/local-one/local-plans-sheet";
import { readAttachment, READABLE_FILES } from "@/components/local-one/read-attachment";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { shouldCaptureLargePaste } from "@/lib/agent/large-text-attachment";
import { applyA2uiMessage } from "@/lib/a2ui/surface-store";
import { LOCAL_ATTACHMENTS_MAX } from "@/lib/desktop/agent";
import type {
  LocalAgentBridge,
  LocalAttachment,
  LocalCard,
  LocalChatMessage,
  LocalChatSummary,
} from "@/lib/desktop/agent";
import { cn } from "@/lib/utils";
import { Button } from "@hushh/morphy/ui/morphy";

const MESSAGE_MAX = 8_000;
const NEAR_END = 120;

const FAILURES: Record<string, string> = {
  no_model: "Choose a model first, then ask again.",
  engine_start_failed: "The model on this computer didn't start.",
  engine_stopped: "The model stopped while answering.",
  out_of_memory: "This computer ran out of memory. Close other apps, or choose a smaller model.",
  context_full: "This is too long for the model. Start a new chat, or ask something shorter.",
  too_long: "This answer got too long, so One stopped here.",
  no_answer: "The model stopped answering.",
  too_many_steps: "One needed too many steps for this.",
  not_saved: "This answer couldn't be saved. Check that the disk isn't full.",
};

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
  const [chats, setChats] = useState<LocalChatSummary[]>([]);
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
  const end = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const shown = useRef<string | undefined>(undefined);
  const running = messages.some(({ status }) => status === "running");

  const show = useCallback((id: string | undefined, next: LocalChatMessage[]) => {
    shown.current = id;
    setChatId(id);
    setMessages(next);
  }, []);

  const open = useCallback(
    async (id: string) => {
      shown.current = id;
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

  async function send(text: string, files: LocalAttachment[]) {
    if ((!text.trim() && !files.length) || running || sending) return;
    setSending(true);
    setProblem("");
    try {
      const added = await agent.send(text, chatId, files);
      setDraft("");
      setAttached([]);
      show(added[0]?.chatId, [...messages, ...added]);
      requestAnimationFrame(() => end.current?.scrollIntoView({ block: "end" }));
      setChats(await agent.listChats());
    } catch (error) {
      setProblem(
        String(error).includes("AGENT_BUSY")
          ? "One is still answering in another chat."
          : "That wasn't sent. Try again.",
      );
    }
    setSending(false);
  }

  async function remove(id: string) {
    await agent.deleteChat(id);
    setChats(await agent.listChats());
    if (shown.current === id) show(undefined, []);
  }

  const menu = (
    <>
      <Button variant="muted" className="justify-start" onClick={() => show(undefined, [])}>
        <Plus aria-hidden className="mr-2 size-4" />
        New chat
      </Button>
      <ul className="min-h-0 flex-1 space-y-0.5 overflow-y-auto py-2">
        {chats.map((chat) => (
          <li key={chat.id} className="group relative">
            <button
              type="button"
              aria-current={chat.id === chatId || undefined}
              onClick={() => void open(chat.id)}
              className={cn(
                "w-full rounded-lg py-2 pl-3 pr-10 text-left text-sm leading-5 [overflow-wrap:anywhere] hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]",
                chat.id === chatId && "bg-foreground/[0.07] font-medium",
              )}
            >
              {chat.title}
            </button>
            <button
              type="button"
              aria-label={`Delete ${chat.title}`}
              onClick={() => void remove(chat.id)}
              className="absolute right-1 top-1 grid size-7 place-items-center rounded-md text-muted-foreground opacity-0 hover:bg-foreground/10 focus-visible:opacity-100 group-hover:opacity-100"
            >
              <Trash2 aria-hidden className="size-4" />
            </button>
          </li>
        ))}
      </ul>
      <Button variant="muted" className="justify-start" onClick={() => setPlansOpen(true)}>
        <ClipboardList aria-hidden className="mr-2 size-4" />
        Tasks
      </Button>
      <Button variant="muted" className="justify-start" onClick={() => setFilesOpen(true)}>
        <FileText aria-hidden className="mr-2 size-4" />
        Your files
      </Button>
      <Button variant="muted" className="justify-start" onClick={onChangeModel}>
        <Cpu aria-hidden className="mr-2 size-4" />
        Change model
      </Button>
      <Button variant="muted" className="justify-start" onClick={onLock}>
        <Lock aria-hidden className="mr-2 size-4" />
        Lock
      </Button>
    </>
  );

  return (
    <div className="flex h-dvh min-h-0 bg-background text-foreground">
      <nav
        aria-label="Chats"
        className="hidden w-64 shrink-0 flex-col gap-1 border-r border-border/60 p-3 md:flex"
      >
        {menu}
      </nav>
      <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
        <SheetContent
          side="left"
          className="flex w-72 flex-col gap-1 p-3 pt-14 md:hidden"
          onClick={() => setMenuOpen(false)}
        >
          <SheetTitle className="sr-only">Chats</SheetTitle>
          <SheetDescription className="sr-only">Your chats and files</SheetDescription>
          {menu}
        </SheetContent>
      </Sheet>

      <main
        className="flex min-w-0 flex-1 flex-col"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          void attach([...event.dataTransfer.files]);
        }}
      >
        <div className="p-2 md:hidden">
          <Button variant="muted" size="icon" aria-label="Menu" onClick={() => setMenuOpen(true)}>
            <Menu aria-hidden className="size-5" />
          </Button>
        </div>
        <div ref={list} className="min-h-0 flex-1 overflow-y-auto px-4 py-6">
          <div className="mx-auto flex max-w-2xl flex-col gap-5">
            {messages.length ? (
              messages.map((message, index) => (
                <Message
                  key={message.id}
                  message={message}
                  onIntent={(intent) => agent.cardAction(message.id, intent)}
                  onRetry={
                    index === messages.length - 1 && !running
                      ? () =>
                          void send(
                            messages[index - 1]?.text ?? "",
                            messages[index - 1]?.attachments ?? [],
                          )
                      : undefined
                  }
                />
              ))
            ) : (
              <div className="space-y-2 py-16 text-center">
                <h1 className="text-2xl font-semibold tracking-tight">What can I do for you?</h1>
                <p className="text-[15px] leading-6 text-muted-foreground">
                  I run on this computer, without the internet. I can remember things, keep your
                  tasks and find what you told me before.
                </p>
              </div>
            )}
            <div ref={end} />
          </div>
        </div>
        <div className="mx-auto w-full max-w-2xl px-4 pb-4">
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
            onSend={() => void send(draft, attached)}
            onPaste={paste}
            maxLength={MESSAGE_MAX}
            label="Message One"
            placeholder="Message One"
            sendDisabled={(!draft.trim() && !attached.length) || sending || reading}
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
            showSend={!running}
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
      </main>
      <LocalPlansSheet agent={agent} open={plansOpen} onOpenChange={setPlansOpen} />
      <LocalFilesSheet agent={agent} open={filesOpen} onOpenChange={setFilesOpen} />
    </div>
  );
}

function Message({
  message,
  onIntent,
  onRetry,
}: {
  message: LocalChatMessage;
  onIntent: (intent: string) => Promise<void>;
  onRetry?: () => void;
}) {
  const { role, text, status, activity, cards, errorCode } = message;
  const isUser = role === "user";
  const running = status === "running";
  const ended =
    status === "stopped"
      ? "You stopped this answer."
      : status === "interrupted"
        ? "One closed before this was finished."
        : status === "failed"
          ? (FAILURES[errorCode ?? ""] ?? "Something went wrong with this answer.")
          : "";
  if (isUser)
    return (
      <div data-message-role="user" className="flex flex-col items-end gap-2">
        {message.attachments ? (
          <ul className="flex flex-wrap justify-end gap-2">
            {message.attachments.map((file, index) => (
              <FileChip key={`${index}${file.name}`} file={file} />
            ))}
          </ul>
        ) : null}
        {text ? (
          <div className={chatMessageWidth(true)}>
            <OneChatBubble tone="user" className="whitespace-pre-wrap [overflow-wrap:anywhere]">
              {text}
            </OneChatBubble>
          </div>
        ) : null}
      </div>
    );
  return (
    <div data-message-role="assistant" data-message-status={status} className="space-y-2">
      {text ? (
        <OneChatBubble tone="assistant" aria-live={running ? "polite" : undefined}>
          <AgentMarkdown text={text} isStreaming={running} />
        </OneChatBubble>
      ) : null}
      {cards.map((card) => (
        <Card key={card.id} card={card} onIntent={onIntent} />
      ))}
      {running && (activity || !text) ? (
        <p role="status" className="text-sm text-muted-foreground motion-safe:animate-pulse">
          {activity ?? "Thinking"}
        </p>
      ) : null}
      {ended ? (
        <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
          {ended}
          {onRetry ? (
            <Button variant="link" size="sm" onClick={onRetry}>
              Try again
            </Button>
          ) : null}
        </p>
      ) : null}
      {!running && text ? <ChatCopyButton text={text} /> : null}
    </div>
  );
}

function FileChip({ file, onRemove }: { file: LocalAttachment; onRemove?: () => void }) {
  return (
    <li className="flex max-w-full items-center gap-2 rounded-xl border border-border/60 bg-foreground/5 px-3 py-2 text-sm">
      <FileText aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">{file.name}</span>
      {file.cut ? <span className="shrink-0 text-muted-foreground">first part only</span> : null}
      {onRemove ? (
        <button
          type="button"
          aria-label={`Remove ${file.name}`}
          onClick={onRemove}
          className="grid size-6 shrink-0 place-items-center rounded-md hover:bg-foreground/10"
        >
          <X aria-hidden className="size-4" />
        </button>
      ) : null}
    </li>
  );
}

function Card({ card, onIntent }: { card: LocalCard; onIntent: (intent: string) => Promise<void> }) {
  const surface = applyA2uiMessage(new Map(), card.surface).get(card.id);
  if (!surface) return null;
  return (
    <A2uiSurfaceView
      surfaceId={card.id}
      surface={surface}
      hostOnly
      onSurfaceAction={(_surfaceId, intent) => onIntent(intent)}
    />
  );
}
