// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { Fragment, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, Ref } from "react";

import { AgentPromptSuggestions } from "@/components/agent/agent-welcome-panel";
import { AgentQueuedStack } from "@/components/agent/agent-queued-stack";
import { OnePresenceAvatar } from "@/components/agent/one-presence-avatar";
import { CHAT_JUMP_CLASSNAME, OneChatTimeSeparator } from "@/components/agent/chat-message-styles";
import type { OneChatReplyMessageDetail } from "@/components/agent/workspace/message-action-bar";
import { useExchangeDeleteReview } from "@/components/agent/workspace/use-exchange-delete-review";
import { ConversationComposer } from "@/components/app-ui/conversation-composer";
import { ArrowBendUpLeft, ChevronDown, Plus, StopSquare, X } from "@/components/icons";
import { Attachment, LocalMessage } from "@/components/local-one/local-message";
import { modelInUse, VisionDownload } from "@/components/local-one/local-pictures";
import { isPicture, readAttachment, READABLE_FILES, readPicture } from "@/components/local-one/read-attachment";
import { useLocalDrafts } from "@/components/local-one/use-local-drafts";
import { LocalVoiceBar, LocalVoiceButton } from "@/components/local-one/local-voice";
import { useLocalVoice } from "@/components/local-one/use-local-voice";
import { computeChatTimeSeparators } from "@/lib/agent/chat-time-separators";
import { shouldCaptureLargePaste } from "@/lib/agent/large-text-attachment";
import { LOCAL_ATTACHMENTS_MAX, LOCAL_PICTURES_MAX } from "@/lib/desktop/agent";
import type {
  LocalAgentBridge,
  LocalAttachment,
  LocalChatMessage,
  LocalChatSummary,
  LocalRating,
} from "@/lib/desktop/agent";
import { LOCAL_PAGES } from "@/lib/desktop/local-pages";
import { useLocalModels } from "@/lib/desktop/use-local-models";
import { buildReplyExcerpt, formatReplyDraftText } from "@/lib/services/agent-chat-message-actions";
import { snapshotVaultUnlockGeneration } from "@/lib/vault/session-epoch";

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

/** A message that One hasn't got yet. */
interface Waiting {
  id: string;
  text: string;
  files: LocalAttachment[];
  /** Its chat. Not the open one, when the person has moved on. */
  place: string;
  createdAtMs: number;
  /** Voice waits for this: whether One got the message. */
  onSent?: (sent: boolean) => void;
}

/** Stands for a reply this page hasn't heard of, such as a scheduled one. */
const SOME_REPLY = "some reply";

const newPlace = () => `new:${crypto.randomUUID()}`;
const isNew = (place: string) => place.startsWith("new:");

export interface LocalConversationHandle {
  openChat(id: string, messageId?: string | null): Promise<void>;
  newChat(): void;
  /** Opens the chat with the newest unsent message, or else the newest chat. */
  openLast(chats: LocalChatSummary[]): Promise<void>;
  /** Keeps what was typed a moment ago. Call it before a lock. */
  keepDraft(): Promise<void>;
  /** Sends a message in a new chat. */
  ask(text: string): void;
  /** Adds a file to a new chat, for a question about it. */
  attach(file: LocalAttachment): void;
}

/** The open chat. The agent keeps it, so this only shows what it says. Stays mounted behind the other pages. */
export function LocalConversation({
  agent,
  active,
  ref,
  onChat,
  onChanged,
  onChangeModel,
  onVoiceSetUp,
}: {
  agent: LocalAgentBridge;
  /** Whether the chat page is showing. */
  active: boolean;
  ref: Ref<LocalConversationHandle>;
  onChat: (id: string | undefined) => void;
  /** The list of chats is different now. */
  onChanged: () => Promise<void>;
  onChangeModel?: () => void;
  /** Voice needs its download first. */
  onVoiceSetUp: () => void;
}) {
  const [messages, setMessages] = useState<LocalChatMessage[]>([]);
  const { draftOf, setDraft, moveNewDraft, loadDrafts, keepDrafts } = useLocalDrafts(agent);
  const [attached, setAttached] = useState<LocalAttachment[]>([]);
  const [reading, setReading] = useState(false);
  const [sending, setSending] = useState(false);
  const [queue, setQueue] = useState<Waiting[]>([]);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  /** The reply One is working on, in any chat, or SOME_REPLY. */
  const [answering, setAnswering] = useState<string | null>(null);
  /** Where new messages go: a chat, or one that doesn't exist yet. */
  const [place, setPlace] = useState(newPlace);
  const [problem, setProblem] = useState("");
  const [replyTo, setReplyTo] = useState<OneChatReplyMessageDetail | null>(null);
  const [away, setAway] = useState(false);
  const model = modelInUse(useLocalModels());
  const editor = useRef<HTMLTextAreaElement>(null);
  const goal = useRef<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  /** The person is at the end, so the chat moves along with new messages. */
  const following = useRef(true);
  const picker = useRef<HTMLInputElement>(null);
  /** The same as `place`, for work that ends later. */
  const shown = useRef(place);
  const chatId = isNew(place) ? undefined : place;
  const draft = draftOf(chatId);
  const running = messages.some(({ status }) => status === "running");
  const voiceBridge = typeof window === "undefined" ? undefined : window.__HUSHH_DESKTOP__?.voice;
  const voice = useLocalVoice({ voice: voiceBridge, messages, onSend: (text) => new Promise((resolve) => send(text, [], resolve)) });
  const stopVoice = voice.stop;
  // Another page or another chat ends a spoken conversation.
  useEffect(() => {
    if (!active) stopVoice();
  }, [active, stopVoice]);

  const goTo = useCallback((next: string) => {
    shown.current = next;
    setPlace(next);
  }, []);
  const show = useCallback((id: string | undefined, next: LocalChatMessage[]) => {
    stopVoice();
    goTo(id ?? newPlace());
    setMessages(next);
    setReplyTo(null);
    following.current = !goal.current;
  }, [goTo, stopVoice]);

  const open = useCallback(
    async (id: string, messageId?: string | null) => {
      shown.current = id;
      goal.current = messageId ?? null;
      const next = await agent.openChat(id);
      if (shown.current === id) show(id, next);
    },
    [agent, show],
  );

  useEffect(() => onChat(chatId), [chatId, onChat]);

  /** Goes to the end, or offers the way there. */
  const keepUp = useCallback(() => {
    if (following.current) end.current?.scrollIntoView({ block: "end" });
    setAway(!following.current && list.current !== null && !isAtEnd(list.current));
  }, []);

  const toEnd = useCallback(() => {
    following.current = true;
    keepUp();
  }, [keepUp]);

  /** Shows what the agent added, unless another chat was opened meanwhile. */
  const add = useCallback(async (work: () => Promise<LocalChatMessage[]>, to = shown.current, replaced = 0) => {
    setSending(true);
    setProblem("");
    try {
      const added = await work();
      const [question, reply] = added as [LocalChatMessage, LocalChatMessage];
      const id = question.chatId;
      setAnswering(reply.id);
      // What waits for the new chat goes there too, and what was typed meanwhile.
      setQueue((now) => now.map((item) => (item.place === to ? { ...item, place: id } : item)));
      if (shown.current === to) {
        goTo(id);
        if (isNew(to)) moveNewDraft(id);
        following.current = true;
        setMessages((now) => [...now.slice(0, now.length - replaced), ...added]);
      }
      await onChanged();
    } finally {
      setSending(false);
    }
  }, [goTo, moveNewDraft, onChanged]);

  const deliver = useCallback(async (item: Waiting) => {
    const { text, files, place: to } = item;
    try {
      await add(() => agent.send(text, isNew(to) ? undefined : to, files), to);
      item.onSent?.(true);
    } catch (error) {
      if (String(error).includes("AGENT_BUSY")) {
        // A scheduled prompt came first.
        setAnswering(SOME_REPLY);
        setQueue((now) => [item, ...now]);
        return;
      }
      setProblem(
        String(error).includes("CHAT_UNKNOWN")
          ? "That chat was deleted, so your message is back here."
          : "That wasn't sent. Try again.",
      );
      const here = isNew(shown.current) ? undefined : shown.current;
      setDraft(here, (now) => [text, now].filter((part) => part.trim()).join("\n\n"));
      setAttached((now) => [...files, ...now]);
      item.onSent?.(false);
    }
  }, [add, agent, setDraft]);

  // Everything typed meanwhile goes out one by one, in order.
  useEffect(() => {
    const [next] = queue;
    if (!next || answering || sending) return;
    setQueue(queue.slice(1));
    void deliver(next);
  }, [answering, deliver, queue, sending]);

  useEffect(
    () =>
      agent.onMessage((message) => {
        if (message.status === "running") setAnswering(message.id);
        else setAnswering((now) => (now === message.id || now === SOME_REPLY ? null : now));
        if (message.chatId !== shown.current) return;
        setMessages((now) => now.map((old) => (old.id === message.id ? message : old)));
      }),
    [agent],
  );

  useEffect(() => {
    if (!content.current) return;
    const sizes = new ResizeObserver(keepUp);
    sizes.observe(content.current);
    return () => sizes.disconnect();
  }, [active, keepUp]);

  useEffect(() => {
    const box = list.current;
    const found = goal.current && box?.querySelector(`[data-message-id="${CSS.escape(goal.current)}"]`);
    if (found) {
      goal.current = null;
      found.scrollIntoView({ block: "center" });
    }
    keepUp();
  }, [keepUp, messages]);

  async function attach(files: Iterable<File>) {
    setProblem("");
    setReading(true);
    const added = [...attached];
    for (const file of files) {
      const room = LOCAL_ATTACHMENTS_MAX - added.reduce((sum, { text }) => sum + text.length, 0);
      try {
        if (!isPicture(file)) added.push(await readAttachment(file, room));
        else if (added.filter(({ picture }) => picture).length < LOCAL_PICTURES_MAX)
          added.push(await readPicture(file));
        else throw new Error(`One can look at ${LOCAL_PICTURES_MAX} pictures at a time.`);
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

  /** Goes out now, or when One has finished its answer. */
  function send(text: string, files: LocalAttachment[] = [], onSent?: Waiting["onSent"]) {
    if (!text.trim() && !files.length) return onSent?.(false);
    const item = { id: crypto.randomUUID(), text, files, place: shown.current, createdAtMs: Date.now(), onSent };
    setQueue((now) => [...now, item]);
  }

  function sendDraft() {
    send(replyTo ? formatReplyDraftText(replyTo, draft) : draft, attached);
    setDraft(chatId, "");
    setAttached([]);
    setReplyTo(null);
  }

  async function regenerate(replyId: string) {
    await add(() => agent.regenerate(replyId), chatId, 2).catch((error) =>
      setProblem(
        String(error).includes("AGENT_BUSY")
          ? "One is still answering in another chat."
          : "That didn't work. Try again.",
      ),
    );
  }

  function removeQueued(id: string) {
    queue.find((item) => item.id === id)?.onSent?.(false);
    setQueue((now) => now.filter((item) => item.id !== id));
  }

  function saveQueued(id: string) {
    const text = editing?.text.trim();
    if (text) setQueue((now) => now.map((item) => (item.id === id ? { ...item, text } : item)));
    setEditing(null);
  }

  async function change(work: Promise<void>) {
    setProblem("");
    try {
      await work;
    } catch {
      setProblem("That wasn't saved. Try again.");
    }
    await onChanged();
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
    active,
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

  useImperativeHandle(ref, () => ({
    openChat: open,
    newChat: () => show(undefined, []),
    openLast: async (chats) => {
      const unsent = await loadDrafts();
      if (!isNew(shown.current) || unsent === null) return;
      const last = chats.find(({ id }) => id === unsent) ?? chats[0];
      if (last) await open(last.id);
    },
    keepDraft: keepDrafts,
    ask: (text) => {
      show(undefined, []);
      send(text);
    },
    attach: (file) => {
      show(undefined, []);
      setAttached([file]);
      requestAnimationFrame(() => editor.current?.focus({ preventScroll: true }));
    },
  }));
  const waiting = queue.filter((item) => item.place === place && (answering !== null || sending));
  const needsVision = model && model.vision?.state !== "ready" && attached.some(({ picture }) => picture);
  const hasDraft = Boolean(draft.trim() || attached.length);

  if (!active) return deleteExchangeDialog;
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        void attach([...event.dataTransfer.files]);
      }}
    >
      <div
        ref={list}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-6"
        onScroll={({ currentTarget: box }) => {
          following.current = isAtEnd(box);
          setAway(!following.current);
        }}
      >
        <div ref={content} className="mx-auto flex max-w-2xl flex-col gap-5">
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
                  agent={agent}
                  message={message}
                  actions={actions}
                  onIntent={(intent) => agent.cardAction(message.id, intent)}
                  onRetry={
                    last
                      ? () =>
                          message.cards.length
                            ? send(messages[index - 1]?.text ?? "", messages[index - 1]?.attachments)
                            : void regenerate(message.id)
                      : undefined
                  }
                  onAsk={last ? send : undefined}
                  onRegenerate={
                    last && message.status === "done" && !message.cards.length
                      ? () => void regenerate(message.id)
                      : undefined
                  }
                />
              </Fragment>
            );
          })}
          {messages.length ? null : (
            <div className="space-y-2 py-10 text-center">
              <OnePresenceAvatar state="connected" presentation="profile" className="mx-auto mb-5 size-44" />
              <h1 className="text-2xl font-semibold tracking-tight">What can I do for you?</h1>
              <p className="text-[15px] leading-6 text-muted-foreground">
                I run on this computer, without the internet. I can remember things, keep your
                tasks and find what you told me before.
              </p>
              <AgentPromptSuggestions
                prompts={STARTERS}
                disabled={sending}
                onPromptSelect={(prompt) => send(prompt)}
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
        <AgentQueuedStack
          prompts={waiting.map(({ files, ...item }) => ({ ...item, text: item.text || (files[0]?.name ?? "") }))}
          hasComposerDraft={hasDraft}
          editingId={editing?.id ?? null}
          editingText={editing?.text ?? ""}
          onEditStart={({ id, text }) => setEditing({ id, text })}
          onEditChange={(text) => setEditing((now) => now && { ...now, text })}
          onEditSave={saveQueued}
          onEditCancel={() => setEditing(null)}
          onRemove={removeQueued}
          onSendNow={() => void agent.stop()}
        />
        {needsVision ? <VisionDownload model={model} /> : null}
        {attached.length ? (
          <ul className="flex flex-wrap gap-2 pb-2">
            {attached.map((file, index) => (
              <Attachment
                key={`${index}${file.name}`}
                agent={agent}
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
        {voice.problem ? (
          <p role="alert" className="pb-2 text-sm text-destructive">
            {voice.problem}
          </p>
        ) : null}
        {voice.phase === "idle" ? null : <LocalVoiceBar voice={voice} />}
        <ConversationComposer
          variant="pill"
          value={draft}
          onChange={(text) => setDraft(chatId, text)}
          onSend={sendDraft}
          onPaste={paste}
          maxLength={MESSAGE_MAX - (replyTo ? QUOTE_MAX : 0)}
          editorRef={editor}
          label="Message One"
          placeholder="Message One"
          sendDisabled={!hasDraft || reading || Boolean(needsVision)}
          leadingAction={
            <button
              type="button"
              aria-label="Add files"
              onClick={() => picker.current?.click()}
              className="grid size-9 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
            >
              <Plus aria-hidden className="size-4" />
            </button>
          }
          trailingAction={
            <>
              {onChangeModel ? (
                <button
                  type="button"
                  data-testid="local-composer-model-switcher"
                  onClick={onChangeModel}
                  className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-full border border-[color:color-mix(in_oklab,var(--foreground)_11%,transparent)] bg-[color:color-mix(in_oklab,var(--foreground)_3.5%,var(--background))] px-2.5 text-[12.5px] font-medium text-foreground transition-colors hover:bg-foreground/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
                >
                  <span className="max-w-[9rem] text-left leading-4 [overflow-wrap:anywhere]">{model?.displayName ?? "Model"}</span>
                  <ChevronDown aria-hidden className="size-3.5 text-muted-foreground" />
                </button>
              ) : null}
              {voiceBridge && voice.phase === "idle" ? (
                <LocalVoiceButton bridge={voiceBridge} onStart={voice.start} onSetUp={onVoiceSetUp} />
              ) : null}
            </>
          }
          showSend={!running || hasDraft}
          emptyAction={
            <button
              type="button"
              aria-label="Stop"
              onClick={() => void agent.stop()}
              className="grid size-9 shrink-0 place-items-center rounded-full bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/50"
            >
              <StopSquare aria-hidden className="size-4" />
            </button>
          }
        />
      </div>
      {deleteExchangeDialog}
    </div>
  );
}

const isAtEnd = (box: HTMLElement) =>
  box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_END;
