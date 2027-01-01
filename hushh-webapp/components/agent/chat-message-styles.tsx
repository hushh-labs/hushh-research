import type { ComponentPropsWithoutRef, ReactNode } from "react";

import { cn } from "@/lib/utils";

/** Opening-chat copy, also used by Puppy's introduction and connection states. */
export const CHAT_WELCOME_COPY_CLASSNAME =
  "text-[16px] leading-7 text-muted-foreground max-sm:font-[family-name:var(--font-app-body)] sm:text-[17px]";

/** Shared presentation only: live chat and the read-only product introduction. */
export const CHAT_USER_BUBBLE_CLASSNAME =
  "rounded-2xl rounded-br-[6px] bg-[linear-gradient(145deg,var(--app-accent),var(--app-accent-deep))] px-4 py-2 text-[color:var(--app-accent-fg)] shadow-[0_12px_28px_-22px_var(--app-accent-deep)]";

export const CHAT_ASSISTANT_BODY_CLASSNAME = "px-0 py-1 text-foreground";

/**
 * Antigravity document-first answer surface: unboxed prose directly on the canvas,
 * letting headings, code blocks, tables, and structured cards breathe without gray boxes.
 */
export const ONE_CHAT_ASSISTANT_BUBBLE_CLASSNAME =
  "px-0 py-1 text-one-body text-foreground";

/** The bordered surface that reply bubbles and structured cards share. */
export const ONE_CHAT_MUSE_SURFACE_CLASSNAME =
  "rounded-[16px] border border-[color:color-mix(in_oklab,var(--foreground)_11%,transparent)] bg-[color:var(--app-card-surface-default-solid,var(--background))] shadow-[0_1px_2px_rgba(15,23,42,0.04)] dark:shadow-none";

/**
 * Assistant reply card surface used for discrete settled reply blocks and
 * active streaming prose inside the assistant column.
 */
export const ONE_CHAT_MUSE_BUBBLE_CLASSNAME =
  `${ONE_CHAT_MUSE_SURFACE_CLASSNAME} px-[clamp(1rem,2.4vw,1.25rem)] py-[clamp(0.875rem,2.2vw,1.125rem)] text-one-body leading-[1.55] text-foreground [overflow-wrap:anywhere]`;

/**
 * Incoming message-block card surface shared by structured cards in One chat:
 * left-aligned at 32rem, crisp bordered card surface, and readable muted contrast.
 */
export const ONE_CHAT_MUSE_CARD_CLASSNAME =
  `w-full min-w-0 max-w-[32rem] overflow-hidden ${ONE_CHAT_MUSE_SURFACE_CLASSNAME} [--muted-foreground:color-mix(in_oklab,var(--foreground)_66%,var(--background))] [--app-section-label:var(--muted-foreground)] [--app-secondary-label:var(--muted-foreground)]`;

/** The strip that names where a structured card comes from, and one item listed inside it. */
export const CHAT_CARD_HEADER_CLASSNAME =
  "flex items-center gap-2 border-b border-[color:color-mix(in_oklab,var(--foreground)_10%,transparent)] bg-[color:color-mix(in_oklab,var(--foreground)_3.5%,var(--background))] px-4 py-2.5";
export const CHAT_CARD_LABEL_CLASSNAME =
  "text-xs font-semibold uppercase tracking-[0.05em] text-muted-foreground";
export const CHAT_CARD_ROW_CLASSNAME =
  "min-w-0 space-y-0.5 break-words rounded-[8px] border border-[color:color-mix(in_oklab,var(--foreground)_10%,transparent)] bg-[color:color-mix(in_oklab,var(--foreground)_2.5%,var(--background))] px-3.5 py-2.5 [overflow-wrap:anywhere]";

type OneChatBubbleProps = Omit<ComponentPropsWithoutRef<"div">, "children"> & {
  children: ReactNode;
  tone: "user" | "assistant" | "plain";
};

/**
 * The exact bubble primitive used by One's transcript and connection messages.
 * Data surfaces may differ, but visual chat grammar must have one source.
 */
export function OneChatBubble({
  children,
  className,
  tone,
  ...props
}: OneChatBubbleProps) {
  return (
    <div
      data-one-chat-bubble={tone}
      className={cn(
        "text-one-body",
        tone === "user"
          ? CHAT_USER_BUBBLE_CLASSNAME
          : tone === "assistant"
            ? ONE_CHAT_ASSISTANT_BUBBLE_CLASSNAME
            : "px-0 py-1 text-foreground",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

/** The centered date/time marker that starts a One chat message group. */
export function OneChatTimeSeparator({
  dateTime,
  label,
  accessibleLabel = label,
}: {
  accessibleLabel?: string;
  dateTime?: string;
  label: string;
}) {
  const content = (
    <>
      <span aria-hidden="true">{label}</span>
      <span className="sr-only">{accessibleLabel}</span>
    </>
  );

  return (
    <div className="flex justify-center whitespace-nowrap pb-0 pt-1 first:pt-0">
      {dateTime ? (
        <time
          dateTime={dateTime}
          title={accessibleLabel}
          className="whitespace-nowrap text-one-caption font-medium tabular-nums text-[color:var(--one-chat-meta)]"
        >
          {content}
        </time>
      ) : (
        <span className="whitespace-nowrap text-one-caption font-medium tabular-nums text-[color:var(--one-chat-meta)]">
          {content}
        </span>
      )}
    </div>
  );
}

/** Shared geometry across the Cloud and private pod transcripts. */
export const CHAT_TRANSCRIPT_CLASSNAME =
  "agent-chat-transcript-scroll h-full w-full touch-pan-y overscroll-y-contain overflow-y-auto px-4 pt-[calc(var(--one-chat-top-bar-height,56px)+var(--agent-chat-header-safe-top,0px)+1.25rem)] scroll-pt-[calc(148px+var(--agent-chat-header-safe-top,0px))] md:scroll-pt-[max(calc(196px_+_var(--agent-chat-header-safe-top,0px)),calc(var(--agent-chat-header-height,67px)_+_1.5rem),calc(var(--top-shell-live-height,0px)_+_1rem))] [scrollbar-gutter:stable_both-edges] scrollbar-thin scrollbar-thumb-muted scrollbar-track-transparent sm:px-5 [--agent-chat-transcript-bottom-inset:calc(max(var(--agent-chat-native-occlusion,0px),calc(var(--agent-chat-composer-bottom,5rem)_+_var(--agent-chat-composer-stack-height,4.5rem)))_+_var(--agent-chat-jump-slot)_+_2.5rem)] pb-[var(--agent-chat-transcript-bottom-inset)] scroll-pb-[var(--agent-chat-transcript-bottom-inset)] lg:px-6";

// Stop the dock measurements and computed padding at the column. Only the
// scrollport consumes them, so a growing composer need not restyle each row.
export const CHAT_COLUMN_CLASSNAME =
  "agent-chat-transcript-column mx-auto flex min-h-full w-full max-w-[var(--app-shell-agent)] flex-col gap-5 pt-2 md:pt-3 " +
  "[--agent-chat-composer-stack-height:initial] [--agent-chat-native-occlusion:initial] [--agent-chat-transcript-bottom-inset:initial]";

export function chatMessageWidth(isUser: boolean) {
  return isUser ? "min-w-0 max-w-[88%] sm:max-w-[min(76%,42rem)]" : "min-w-0 w-full max-w-[68ch]";
}

export const CHAT_JUMP_CLASSNAME =
  "pointer-events-auto inline-flex h-[var(--agent-chat-jump-height)] items-center justify-center gap-1.5 rounded-full bg-[color:var(--app-accent)] max-sm:w-[var(--agent-chat-jump-height)] max-sm:px-0 sm:pl-4 sm:pr-3 text-one-label font-semibold tabular-nums text-[color:var(--app-accent-fg)] shadow-[0_10px_28px_-12px_var(--app-accent-deep)] transition-[transform,opacity] hover:bg-[color:var(--app-accent-hover)] active:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/50 focus-visible:ring-offset-2 focus-visible:ring-offset-[color:var(--one-chat-canvas)] motion-reduce:transition-none";
