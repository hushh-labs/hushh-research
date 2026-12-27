"use client";

import type { ReactNode } from "react";
import { ArrowBendUpLeft, Trash2 } from "@/components/icons";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { ChatCopyButton } from "@/components/agent/chat-copy-button";
import { cn } from "@/lib/utils";

export const ONE_CHAT_REPLY_MESSAGE_EVENT = "one:reply-message";

export type OneChatReplyMessageDetail = {
  messageId: string;
  role: "user" | "assistant";
  text: string;
  conversationId?: string | null;
};

export function dispatchOneChatReplyMessage(detail: OneChatReplyMessageDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<OneChatReplyMessageDetail>(ONE_CHAT_REPLY_MESSAGE_EVENT, {
      detail,
    }),
  );
}

export const DELETE_EXCHANGE_LABEL = "Delete exchange";
export const DELETE_EXCHANGE_HINT =
  "Removes your message, One's tool work, and reply from chat history and context.";
export const DELETE_EXCHANGE_TOOLTIP =
  "Deletes this entire exchange (your message, One's tool work, and One's reply) from chat history and One's conversation context.";

export const MESSAGE_ACTION_ICON_BUTTON_CLASSNAME =
  "relative grid h-7 w-7 touch-manipulation place-items-center overflow-hidden rounded-md border border-transparent text-[rgba(0,0,0,0.46)] transition-[background-color,border-color,color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 [@media(hover:hover)_and_(pointer:fine)]:hover:border-black/10 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-black/[0.04] [@media(hover:hover)_and_(pointer:fine)]:hover:text-[#1d1d1f] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 dark:text-zinc-500 [@media(hover:hover)_and_(pointer:fine)]:dark:hover:border-white/10 [@media(hover:hover)_and_(pointer:fine)]:dark:hover:bg-white/[0.06] [@media(hover:hover)_and_(pointer:fine)]:dark:hover:text-zinc-200";

const MESSAGE_DELETE_ICON_BUTTON_CLASSNAME =
  "relative grid h-7 w-7 touch-manipulation place-items-center overflow-hidden rounded-md border border-transparent text-[rgba(0,0,0,0.46)] transition-[background-color,border-color,color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 [@media(hover:hover)_and_(pointer:fine)]:hover:border-destructive/20 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-destructive/[0.08] [@media(hover:hover)_and_(pointer:fine)]:hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive/60 dark:text-zinc-500 [@media(hover:hover)_and_(pointer:fine)]:dark:hover:border-destructive/30 [@media(hover:hover)_and_(pointer:fine)]:dark:hover:bg-destructive/15 [@media(hover:hover)_and_(pointer:fine)]:dark:hover:text-destructive";

export type MessageActionBarProps = {
  messageId: string;
  role: "user" | "assistant";
  text: string;
  conversationId?: string | null;
  /** Optional direct callback; when omitted, Reply dispatches `one:reply-message`. */
  onReplyMessage?: (detail: OneChatReplyMessageDetail) => void;
  /** Optional delete callback; renders Delete only when provided. */
  onDeleteMessage?: (messageId: string) => void;
  /** Defaults to true when message text is non-empty. */
  showCopy?: boolean;
  /** Defaults to true when message text is non-empty. */
  showReply?: boolean;
  /** Optional custom copy control slot (used by AgentBubble to retain direct ownership). */
  copyControl?: ReactNode;
  /** Optional role-specific controls (for example assistant Like/Dislike/Report). */
  extraActions?: ReactNode;
  /** Optional trailing action (for example Regenerate/Try again directly under the message). */
  trailingActions?: ReactNode;
  className?: string;
};

export function MessageActionBar({
  messageId,
  role,
  text,
  conversationId,
  onReplyMessage,
  onDeleteMessage,
  showCopy = true,
  showReply = true,
  copyControl,
  extraActions,
  trailingActions,
  className,
}: MessageActionBarProps) {
  const hasText = text.trim().length > 0;
  const isUser = role === "user";
  const shouldRenderCopy = showCopy && hasText;
  const shouldRenderReply = showReply && hasText;
  const shouldRenderDelete = Boolean(onDeleteMessage);

  if (
    !shouldRenderCopy &&
    !shouldRenderReply &&
    !shouldRenderDelete &&
    !extraActions &&
    !trailingActions
  ) {
    return null;
  }

  const handleReply = () => {
    const detail: OneChatReplyMessageDetail = {
      messageId,
      role,
      text,
      conversationId: conversationId ?? null,
    };
    if (onReplyMessage) {
      onReplyMessage(detail);
    } else {
      dispatchOneChatReplyMessage(detail);
    }
  };

  return (
    <div
      data-message-action-bar={role}
      className={cn(
        "flex items-center gap-1",
        isUser && "justify-end",
        className,
      )}
    >
      {shouldRenderCopy
        ? (copyControl ?? (
            <ChatCopyButton
              text={text}
              label={isUser ? "Copy message" : "Copy response"}
            />
          ))
        : null}
      {shouldRenderReply ? (
        <button
          type="button"
          onClick={handleReply}
          className={MESSAGE_ACTION_ICON_BUTTON_CLASSNAME}
          aria-label="Reply to message"
          title="Reply"
        >
          <ArrowBendUpLeft className="h-3.5 w-3.5" aria-hidden="true" />
          <MaterialRipple variant="none" effect="glass" />
        </button>
      ) : null}
      {extraActions}
      {shouldRenderDelete ? (
        <button
          type="button"
          onClick={() => onDeleteMessage?.(messageId)}
          className={MESSAGE_DELETE_ICON_BUTTON_CLASSNAME}
          aria-label={DELETE_EXCHANGE_LABEL}
          aria-description={DELETE_EXCHANGE_TOOLTIP}
          title={DELETE_EXCHANGE_TOOLTIP}
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          <MaterialRipple variant="none" effect="glass" />
        </button>
      ) : null}
      {trailingActions}
    </div>
  );
}
