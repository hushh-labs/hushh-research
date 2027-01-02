// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useState } from "react";

import { A2uiSurfaceView } from "@/components/a2ui/a2ui-surface-view";
import { AgentFollowUpSuggestions, visibleFollowUps } from "@/components/agent/agent-follow-up-suggestions";
import { chatMessageWidth, OneChatBubble } from "@/components/agent/chat-message-styles";
import { OneThinkingIndicator, OneThinkingMascot } from "@/components/agent/one-thinking-indicator";
import { PuppyThinkingTrail } from "@/components/agent/puppy-thinking-trail";
import { ChatListExportBar } from "@/components/agent/workspace/chat-list-export-bar";
import { MessageActionBar } from "@/components/agent/workspace/message-action-bar";
import type { OneChatReplyMessageDetail } from "@/components/agent/workspace/message-action-bar";
import {
  MessageLongPressSheet,
  MuseBlockActionMenu,
  MuseReplyBlocks,
  useTouchLongPress,
} from "@/components/agent/workspace/muse-reply-blocks";
import type { LongPressTarget } from "@/components/agent/workspace/muse-reply-blocks";
import { FileText, X } from "@/components/icons";
import { LocalPicture } from "@/components/local-one/local-pictures";
import { LocalSources } from "@/components/local-one/local-sources";
import { applyA2uiMessage } from "@/lib/a2ui/surface-store";
import type { LocalAgentBridge, LocalAttachment, LocalCard, LocalChatMessage, LocalRating } from "@/lib/desktop/agent";
import { Button } from "@hushh/morphy/ui/morphy";

const FAILURES: Record<string, string> = {
  no_model: "Choose a model first, then ask again.",
  engine_start_failed: "The model on this computer didn't start.",
  engine_stopped: "The model stopped while answering.",
  out_of_memory: "This computer ran out of memory. Close other apps, or choose a smaller model.",
  context_full: "This is too long for the model. Start a new chat, or ask something shorter.",
  no_vision: "This model can't see pictures yet. Add the picture again to download what it needs.",
  too_long: "This answer got too long, so One stopped here.",
  no_answer: "The model stopped answering.",
  too_many_steps: "One needed too many steps for this.",
  not_saved: "This answer couldn't be saved. Check that the disk isn't full.",
};

/** As formatReplyDraftText writes it. */
const QUOTED = /^> (You|One): (.+)\n\n([\s\S]+)$/;

export interface LocalMessageActions {
  onReply: (detail: OneChatReplyMessageDetail) => void;
  onDelete: (messageId: string) => void;
  onRate: (messageId: string, rating: LocalRating) => void;
}

/** One message with the web chat's own bubbles and menus. */
export function LocalMessage({
  agent,
  message,
  actions: { onReply, onDelete, onRate },
  onIntent,
  onRetry,
  onRegenerate,
  onAsk,
}: {
  agent: LocalAgentBridge;
  message: LocalChatMessage;
  actions: LocalMessageActions;
  onIntent: (intent: string) => Promise<void>;
  /** Asks again after a reply that failed or was stopped. */
  onRetry?: () => void;
  onRegenerate?: () => void;
  /** Sends one of the suggested next steps. Only for the newest reply. */
  onAsk?: (text: string) => void;
}) {
  const [held, setHeld] = useState<LongPressTarget | null>(null);
  const { id, chatId, role, text, rating = null, status, activity, cards, errorCode } = message;
  const isUser = role === "user";
  const running = status === "running";
  const followUps = visibleFollowUps({ ...message, status: status === "done" ? "done" : "error" }, id, false);
  const quoted = isUser ? QUOTED.exec(text) : null;
  const ended =
    status === "stopped"
      ? "You stopped this answer."
      : status === "interrupted"
        ? "One closed before this was finished."
        : status === "failed"
          ? (FAILURES[errorCode ?? ""] ?? "Something went wrong with this answer.")
          : "";
  const hold = (part: string, trigger: HTMLElement) => setHeld({ trigger, text: part, role });
  const holdProps = useTouchLongPress(isUser ? (trigger) => hold(text, trigger) : undefined);
  const rate = isUser ? undefined : (next: LocalRating) => onRate(id, next);
  const remove = () => onDelete(id);
  const sheet = held ? (
    <MessageLongPressSheet
      target={held}
      fullText={text}
      onExitComplete={() => setHeld(null)}
      onReply={(part) => onReply({ messageId: id, role, text: part, conversationId: chatId })}
      rating={rating}
      onRate={rate}
      onRetry={onRegenerate}
      onDelete={remove}
    />
  ) : null;
  // Beside the message with a mouse, below it in a narrow window or with touch.
  const row =
    !running && text ? (
      <div data-muse-block-actions="true">
        <MessageActionBar
          messageId={id}
          role={role}
          text={text}
          conversationId={chatId}
          onReplyMessage={onReply}
          onDeleteMessage={remove}
        />
      </div>
    ) : null;
  if (isUser)
    return (
      <div data-message-role="user" data-message-id={id} className="flex flex-col items-end gap-2">
        {message.attachments ? (
          <ul className="flex flex-wrap justify-end gap-2">
            {message.attachments.map((file, index) => (
              <Attachment key={`${index}${file.name}`} agent={agent} file={file} />
            ))}
          </ul>
        ) : null}
        {text ? (
          <div className={chatMessageWidth(true)}>
            <div className="one-muse-message-row flex min-w-0 flex-row-reverse items-center gap-1">
              <OneChatBubble
                tone="user"
                className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]"
                {...holdProps}
              >
                {quoted ? (
                  <span className="mb-1.5 block border-l-2 border-current/40 pl-2.5 text-sm opacity-80">
                    <span className="block font-medium">{quoted[1]}</span>
                    {quoted[2]}
                  </span>
                ) : null}
                {quoted ? quoted[3] : text}
              </OneChatBubble>
              <MuseBlockActionMenu
                id="your-message"
                label="your message"
                text={text}
                role="user"
                messageId={id}
                conversationId={chatId}
                menuAlign="left"
                onReplyMessage={onReply}
                onDeleteMessage={remove}
              />
            </div>
          </div>
        ) : null}
        {row}
        {sheet}
      </div>
    );
  return (
    <div data-message-role="assistant" data-message-id={id} data-message-status={status} className="space-y-2">
      {message.thinking ? (
        <PuppyThinkingTrail text={message.thinking} thoughtMs={running ? message.thinkingMs : (message.thinkingMs ?? 0)} />
      ) : null}
      {text ? (
        <div className={chatMessageWidth(false)} aria-live={running ? "polite" : undefined}>
          <MuseReplyBlocks
            oneBubble
            text={text}
            messageId={id}
            conversationId={chatId}
            isStreaming={running}
            showCursor={running}
            showBlockMenus={!running}
            rating={rating}
            onRate={rate}
            onRetry={onRegenerate}
            onReplyMessage={onReply}
            onDeleteMessage={remove}
            onTouchHold={running ? undefined : hold}
            footer={
              onAsk && followUps.length ? (
                <AgentFollowUpSuggestions suggestions={followUps} onSelect={onAsk} />
              ) : undefined
            }
          />
        </div>
      ) : null}
      {cards.map((card) => (
        <Card key={card.id} card={card} onIntent={onIntent} />
      ))}
      {message.searches ? <LocalSources searches={message.searches} /> : null}
      {running && (activity || !text) ? (
        <div className="flex items-center gap-2">
          <OneThinkingMascot phase={activity ? "working" : "thinking"} />
          {activity ? (
            <p role="status" className="text-sm text-muted-foreground motion-safe:animate-pulse">
              {activity}
            </p>
          ) : (
            <OneThinkingIndicator />
          )}
        </div>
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
      {status === "done" ? <ChatListExportBar text={text} besideCard={cards.length > 0} /> : null}
      {!text && onAsk && followUps.length ? (
        <AgentFollowUpSuggestions suggestions={followUps} onSelect={onAsk} />
      ) : null}
      {row}
      {sheet}
    </div>
  );
}

export function Attachment({
  agent,
  file,
  onRemove,
}: {
  agent: LocalAgentBridge;
  file: LocalAttachment;
  onRemove?: () => void;
}) {
  if (file.picture || file.pictureId) return <LocalPicture agent={agent} file={file} onRemove={onRemove} />;
  return (
    <li className="flex max-w-full items-center gap-2 rounded-xl border border-border/60 bg-foreground/5 px-3 py-2 text-sm">
      <FileText aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{file.name}</span>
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
    <div className="w-fit min-w-[min(100%,18rem)] max-w-full">
      <A2uiSurfaceView
        surfaceId={card.id}
        surface={surface}
        hostOnly
        onSurfaceAction={(_surfaceId, intent) => onIntent(intent)}
      />
    </div>
  );
}
