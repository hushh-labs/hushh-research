"use client";

/**
 * The running conversation: what you said, what One said.
 *
 * A polite live region so a screen reader hears each finished line once;
 * partial lines are `aria-busy` so they are not read mid-word. Text here is
 * display only — the reducer never derives state from it, and neither does
 * this component.
 */

import { useEffect, useRef } from "react";

import type { TranscriptItem } from "@/lib/one-voice/session-types";
import { cn } from "@/lib/utils";

export type VoiceTranscriptProps = {
  items: TranscriptItem[];
  /** Show only the latest line, on one line. */
  collapsed?: boolean;
  /** The panel owns whether an empty conversation should be shown beside live work. */
  showEmptyState?: boolean;
  /** Optimistic typed prompt shown while the live session connects. */
  pendingUserText?: string | null;
  /** Shows a subtle thinking cue while One prepares a response. */
  thinking?: boolean;
  className?: string;
};

const ROLE_LABEL: Record<TranscriptItem["role"], string> = {
  you: "You",
  one: "One",
};

/** The one-line status for the pill while the panel is collapsed. */
export function transcriptStatusLine(items: TranscriptItem[]): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!item) continue;
    const clean = item.text.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    return item.role === "you" ? `You said: ${clean}` : `One: ${clean}`;
  }
  return null;
}

export function VoiceTranscript({
  items,
  collapsed = false,
  showEmptyState = true,
  pendingUserText,
  thinking = false,
  className,
}: VoiceTranscriptProps) {
  const endRef = useRef<HTMLDivElement | null>(null);
  const visible = items.filter((item) => item.text.trim().length > 0);
  const cleanPending = pendingUserText?.trim() || null;
  const pendingAlreadyEchoed =
    cleanPending !== null &&
    visible.some(
      (item) => item.role === "you" && item.text.trim() === cleanPending,
    );
  const showPendingUser = !collapsed && cleanPending !== null && !pendingAlreadyEchoed;
  const shown = collapsed ? visible.slice(-1) : visible;
  const lastId = shown[shown.length - 1]?.id ?? null;
  const lastText = shown[shown.length - 1]?.text ?? "";
  const lastItemIsUser =
    showPendingUser || (shown.length > 0 && shown[shown.length - 1]?.role === "you");

  useEffect(() => {
    if (collapsed) return;
    endRef.current?.scrollIntoView?.({ block: "end" });
  }, [collapsed, lastId, lastText, showPendingUser, thinking]);

  return (
    <div
      role="log"
      aria-live="polite"
      aria-relevant="additions text"
      aria-label="Conversation with One"
      data-testid="one-voice-transcript"
      data-collapsed={collapsed || undefined}
      className={cn("flex flex-col gap-2.5", className)}
    >
      {showEmptyState && shown.length === 0 && !showPendingUser ? (
        <p
          className="text-[13.5px] font-normal leading-5 text-[color:var(--app-secondary-label)]"
          data-testid="one-voice-transcript-empty"
        >
          Your messages will appear here.
        </p>
      ) : null}
      {shown.map((item) =>
        collapsed ? (
          <p
            key={item.id}
            data-testid="one-voice-transcript-line"
            data-role={item.role}
            data-final={item.final || undefined}
            aria-busy={!item.final}
            className={cn(
              "line-clamp-1 text-[14px] leading-5",
              item.role === "you"
                ? "text-[color:var(--app-secondary-label)]"
                : "text-[color:var(--app-label)]",
              !item.final && "one-voice-transcript-partial",
            )}
          >
            <span className="mr-1.5 text-[12px] font-semibold text-[color:var(--app-section-label)]">
              {ROLE_LABEL[item.role]}
            </span>
            {item.text}
            {!item.final ? (
              <span className="sr-only"> (still speaking)</span>
            ) : null}
          </p>
        ) : (
          <div
            key={item.id}
            data-testid="one-voice-transcript-line"
            data-role={item.role}
            data-final={item.final || undefined}
            aria-busy={!item.final}
            className={cn(
              "flex flex-col gap-0.5 text-[14px] leading-[1.45]",
              item.role === "you"
                ? "self-end max-w-[84%] rounded-[18px] rounded-br-[6px] border border-[color:var(--app-accent)]/20 bg-[color:var(--app-accent)]/12 px-3.5 py-2 text-[color:var(--app-label)]"
                : "self-start max-w-[92%] rounded-[18px] rounded-bl-[6px] border border-foreground/[0.06] bg-foreground/[0.035] px-3.5 py-2.5 text-[color:var(--app-label)] dark:border-white/[0.08] dark:bg-white/[0.05]",
              !item.final && "one-voice-transcript-partial",
            )}
          >
            <span
              className={cn(
                "text-[10.5px] font-semibold uppercase tracking-[0.06em]",
                item.role === "you"
                  ? "text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]"
                  : "text-[color:var(--app-accent)]",
              )}
            >
              {ROLE_LABEL[item.role]}
            </span>
            <span className="whitespace-pre-wrap break-words">
              {item.text}
              {!item.final ? (
                <span className="sr-only"> (still speaking)</span>
              ) : null}
            </span>
          </div>
        ),
      )}
      {showPendingUser ? (
        <div
          data-testid="one-voice-transcript-pending"
          data-role="you"
          className="flex max-w-[84%] flex-col gap-0.5 self-end rounded-[18px] rounded-br-[6px] border border-[color:var(--app-accent)]/20 bg-[color:var(--app-accent)]/12 px-3.5 py-2 text-[14px] leading-[1.45] text-[color:var(--app-label)]"
        >
          <span className="text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]">
            You
          </span>
          <span className="whitespace-pre-wrap break-words">{cleanPending}</span>
        </div>
      ) : null}
      {!collapsed && thinking && lastItemIsUser ? (
        <div
          data-testid="one-voice-thinking-cue"
          className="inline-flex items-center gap-2 self-start rounded-full border border-foreground/[0.07] bg-foreground/[0.03] px-3 py-1.5 text-[12.5px] font-medium text-[color:var(--app-secondary-label)] dark:border-white/[0.08] dark:bg-white/[0.05]"
        >
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 animate-pulse rounded-full bg-[color:var(--app-accent)]"
          />
          <span className="one-thinking-shimmer-text">One is thinking…</span>
        </div>
      ) : null}
      <div ref={endRef} aria-hidden />
    </div>
  );
}
