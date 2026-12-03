import type { ComponentPropsWithoutRef, ReactNode } from "react";

import { cn } from "@/lib/utils";

/** Opening-chat copy, also used by Puppy's introduction and connection states. */
export const CHAT_WELCOME_COPY_CLASSNAME =
  "text-[16px] leading-7 text-muted-foreground max-sm:font-[family-name:var(--font-app-body)] sm:text-[17px]";

/** Shared presentation only: live chat and the read-only product introduction. */
export const CHAT_USER_BUBBLE_CLASSNAME =
  "rounded-2xl rounded-br-[6px] bg-[linear-gradient(145deg,var(--app-accent),var(--app-accent-deep))] px-3.5 py-2 text-[color:var(--app-accent-fg)] shadow-[0_12px_28px_-22px_var(--app-accent-deep)]";

export const CHAT_ASSISTANT_BODY_CLASSNAME = "px-0.5 py-1 text-foreground";

/**
 * Antigravity document-first answer surface: unboxed prose directly on the canvas,
 * letting headings, code blocks, tables, and structured cards breathe without gray boxes.
 */
export const ONE_CHAT_ASSISTANT_BUBBLE_CLASSNAME =
  "px-0 py-0.5 text-[15px] leading-[1.65] text-foreground";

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
        "text-sm leading-6",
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
          className="whitespace-nowrap text-[11.5px] font-medium tracking-[0.01em] tabular-nums text-[color:var(--one-chat-meta)]"
        >
          {content}
        </time>
      ) : (
        <span className="whitespace-nowrap text-[11.5px] font-medium tracking-[0.01em] tabular-nums text-[color:var(--one-chat-meta)]">
          {content}
        </span>
      )}
    </div>
  );
}
