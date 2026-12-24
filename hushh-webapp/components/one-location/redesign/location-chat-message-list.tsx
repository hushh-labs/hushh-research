"use client";

import { AgentMarkdown } from "@/components/agent/agent-markdown";
import { cn } from "@/lib/utils";
import { SelectionChip } from "@/components/agent/selection-chip";
import type { ChatMessage } from "./use-location-chat";
import { BotAvatar, StateChangedNote, TypingIndicator } from "./location-chat-atoms";

export function ChatMessageList(props: {
  messages: ChatMessage[];
  busy: boolean;
  onRetry?: () => void;
}) {
  const { messages, busy, onRetry } = props;
  return (
    <div
      data-testid="location-chat-log"
      role="log"
      aria-live="polite"
      className="flex min-w-0 flex-col gap-3"
    >
      {messages.map((message) =>
        message.role === "user" ? (
          message.kind === "selection" ? (
            <SelectionChip key={message.id} label={message.text} />
          ) : (
            <div key={message.id} className="flex justify-end">
              <div className="max-w-[85%] [overflow-wrap:anywhere] rounded-2xl rounded-br-md bg-primary px-3.5 py-2 text-sm text-primary-foreground">
                {message.text}
              </div>
            </div>
          )
        ) : (
          <div key={message.id} className="flex items-start gap-2">
            <BotAvatar size={28} />
            <div className="min-w-0 max-w-[85%]">
              <AgentMarkdown
                text={message.text}
                isStreaming={false}
                className={cn(
                  "rounded-2xl rounded-tl-md bg-[color:var(--app-card-surface-compact)] px-3.5 py-2 text-sm text-foreground",
                  message.errored && "text-muted-foreground",
                )}
              />
              {message.stateChanged ? <StateChangedNote /> : null}
              {message.errored ? (
                <button
                  type="button"
                  onClick={onRetry}
                  className="mt-1 text-xs font-semibold text-primary hover:underline"
                >
                  Retry
                </button>
              ) : null}
            </div>
          </div>
        ),
      )}
      {busy ? (
        <div className="flex items-center gap-2">
          <BotAvatar size={28} />
          <div className="rounded-2xl rounded-tl-md bg-[color:var(--app-card-surface-compact)] px-3.5 py-2.5">
            <TypingIndicator />
          </div>
        </div>
      ) : null}
    </div>
  );
}
