"use client";

import { AgentMarkdown } from "@/components/agent/agent-markdown";
import { chatMessageWidth, OneChatBubble } from "@/components/agent/chat-message-styles";
import { PuppyThinkingTrail } from "@/components/agent/puppy-thinking-trail";
import {
  puppyStageLabel,
  puppyStageShowsElapsed,
  type PuppyTurnStage,
} from "@/lib/agent/puppy-turn-copy";
import type { PuppyChatTurn } from "@/lib/agent/use-puppy-turn";
import { ChatCopyButton } from "@/components/agent/chat-copy-button";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";

/** Three soft dots, the same "working" mark One's chat uses. */
function WorkingDots() {
  return (
    <span className="inline-flex items-center gap-1" aria-hidden>
      {["-160ms", "-80ms", "0ms"].map((delay) => (
        <span key={delay} className="size-1.5 rounded-full bg-current motion-safe:animate-bounce" style={{ animationDelay: delay }} />
      ))}
    </span>
  );
}

/** What the turn is doing before any answer text exists, in plain words. */
export function PuppyTurnStatus({ stage, elapsedSeconds, machine }: {
  stage: PuppyTurnStage;
  elapsedSeconds: number;
  machine: string;
}) {
  return (
    <span className="flex min-h-6 items-center gap-2 text-sm text-muted-foreground" role="status" aria-live="polite" data-testid="puppy-turn-status" data-stage={stage}>
      <WorkingDots />
      <span>{puppyStageLabel(stage, elapsedSeconds, machine)}</span>
      {puppyStageShowsElapsed(stage) && elapsedSeconds >= 2 ? (
        <span className="tabular-nums text-xs text-muted-foreground/80" aria-hidden>{elapsedSeconds}s</span>
      ) : null}
    </span>
  );
}

/** One Puppy turn in One's chat grammar: local activity, copy and provenance only. */
export function PuppyChatMessage({ turn, live, stage, elapsedSeconds, machine, onRetry }: {
  turn: PuppyChatTurn;
  /** This is the assistant turn currently streaming. */
  live: boolean;
  stage: PuppyTurnStage;
  elapsedSeconds: number;
  machine: string;
  onRetry?: () => void;
}) {
  const isUser = turn.role === "user";
  const waiting = live && !turn.text;
  return (
    <div data-message-id={turn.id} data-message-role={turn.role}
      data-message-status={live ? "streaming" : "done"} data-agent-settled-row={live ? undefined : "true"}
      className={isUser ? "flex w-full justify-end" : "flex w-full justify-start"}>
      <div className={chatMessageWidth(isUser)}>
        {isUser ? (
          <>
            <OneChatBubble tone="user" className="whitespace-pre-wrap break-words">{turn.text}</OneChatBubble>
            {turn.failure ? (
              <p className="mt-1 flex flex-wrap items-center justify-end gap-x-2 text-right text-xs leading-5 text-muted-foreground" role="alert">
                <span>{turn.failure.message}</span>
                {turn.failure.retryable && onRetry ? (
                  <button type="button" onClick={onRetry} className="relative inline-flex min-h-8 touch-manipulation items-center overflow-hidden rounded-full px-2 font-medium text-[color:var(--app-accent)] transition-opacity motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]">Try again<MaterialRipple variant="none" effect="glass" /></button>
                ) : null}
              </p>
            ) : null}
          </>
        ) : (
          <>
            <OneChatBubble tone="assistant" aria-live={live ? "polite" : undefined} data-agent-streaming={live ? "true" : undefined}>
              {turn.thinking ? <PuppyThinkingTrail text={turn.thinking} thoughtMs={turn.thoughtMs} /> : null}
              {waiting && (stage !== "thinking" || !turn.thinking) ? (
                <PuppyTurnStatus stage={stage} elapsedSeconds={elapsedSeconds} machine={machine} />
              ) : null}
              {turn.text ? <div data-agent-streaming-cursor={live ? "true" : undefined}><AgentMarkdown text={turn.text} isStreaming={live} /></div> : null}
            </OneChatBubble>
            {!live && turn.text ? (
              <div data-agent-response-actions="inline" className="mt-1 flex min-w-0 items-center gap-2">
                <ChatCopyButton text={turn.text} />
                {turn.model ? (
                  <span className="min-w-0 break-words text-[11px] text-[color:var(--one-chat-meta)]" data-testid="puppy-target"
                    title={`${turn.model} on ${machine}`}>{turn.model} on {machine}</span>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
