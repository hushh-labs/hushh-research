"use client";

/**
 * One's onboarding conversation, rendered as ordinary chat.
 *
 * Every turn goes through the SAME assistant/user bubble the workspace uses
 * for real replies (`renderBubble` is the workspace's `AgentBubble`), so the
 * typed-out animation, markdown and spacing are the real ones, not a card that
 * imitates them. Turns are local and ephemeral: they are never added to the
 * conversation sent to the model, and they carry no rate/report controls
 * because no model produced them.
 *
 * Typing reuses `useAnimatedAssistantText` inside the bubble: a turn mounts as
 * `streaming` (text types out from empty) and flips to `done` on the next
 * frame, which the hook finishes typing. Reduced motion mounts it `done`, so
 * the text appears at once.
 */
import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { CheckCircle2, ChevronRight, X } from "@/components/icons";

import { OneNameForm } from "@/components/agent/one-name-form";
import { ConnectorBrandMark } from "@/components/agent/connector-brand-mark";
import type { ChatOnboardingController } from "@/lib/agent/chat-onboarding/use-chat-onboarding";
import type { ChatOnboardingTurn } from "@/lib/agent/chat-onboarding/chat-onboarding-machine";
import { CHAT_ONBOARDING_QUESTIONS, CHAT_ONBOARDING_SKIP_HELP, suggestedOneName } from "@/lib/agent/chat-onboarding/chat-onboarding-script";
import type {
  ChatOnboardingChip,
  ChatOnboardingChipId,
  ChatOnboardingConnectAction,
} from "@/lib/agent/chat-onboarding/chat-onboarding-script";
import { cn } from "@/lib/utils";

/** Structurally a subset of the workspace's `AgentMessage`. */
export type ChatOnboardingBubbleMessage = {
  id: string;
  role: "assistant" | "user";
  text: string;
  timestamp: string;
  /** When the turn was first shown (epoch ms), for the centered time separators. */
  sentAtMs?: number;
  status: "streaming" | "done";
  ephemeral: true;
  renderAsPlainAssistantMessage: true;
};

/**
 * Where onboarding turns sit among real messages. A turn is anchored to the
 * last real message when it was created, so it renders right after that one:
 * before the NEXT message, or at the end when its anchor is the last message.
 * A turn whose anchor is not on screen (another conversation) also goes last.
 */
export type ChatOnboardingSlot =
  | { kind: "top" }
  | { kind: "before"; messageId: string; visibleMessageIds: readonly string[] }
  | { kind: "end"; visibleMessageIds: readonly string[] };

export function turnsForSlot(
  turns: readonly ChatOnboardingTurn[],
  slot: ChatOnboardingSlot,
): ChatOnboardingTurn[] {
  if (slot.kind === "top") return turns.filter((turn) => turn.anchor === null);
  const ids = slot.visibleMessageIds;
  if (slot.kind === "before") {
    const previous = ids[ids.indexOf(slot.messageId) - 1];
    return previous === undefined ? [] : turns.filter((turn) => turn.anchor === previous);
  }
  const last = ids.at(-1);
  return turns.filter(
    (turn) => turn.anchor !== null && (turn.anchor === last || !ids.includes(turn.anchor)),
  );
}

/** Mirrors the bubble hook's base rate (620 chars/s) for pacing chips and turns. */
export function estimateTypingMs(text: string): number {
  return Math.min(1600, Math.round((text.length / 620) * 1000));
}

/** Consecutive new assistant turns type one after another, not over each other. */
export function turnRevealDelays(
  turns: readonly ChatOnboardingTurn[],
  shown: ReadonlyMap<string, string>,
  reducedMotion: boolean,
): number[] {
  const delays: number[] = [];
  let elapsed = 0;
  for (const turn of turns) {
    const typed = !reducedMotion && turn.role === "assistant" && !shown.has(turn.id);
    delays.push(typed ? elapsed : 0);
    if (typed) elapsed += estimateTypingMs(turn.text) + 120;
  }
  return delays;
}

function formatTimeLabel(): string {
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(
    new Date(),
  );
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

const CHIP_CLASS =
  "inline-flex min-h-11 max-w-full items-center rounded-2xl border border-[color:var(--app-glass-border)] bg-[color:var(--app-glass-surface)] px-4 py-2.5 text-left text-sm font-medium leading-5 text-foreground shadow-[var(--app-glass-shadow)] transition-colors duration-150 hover:bg-[color:var(--app-shell-surface-bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60 active:opacity-90 disabled:pointer-events-none disabled:opacity-60";
const QUIET_CHIP_CLASS =
  "inline-flex min-h-11 items-center rounded-2xl px-3 py-2.5 text-sm font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60 disabled:pointer-events-none disabled:opacity-60";

export function ChatOnboardingChips({
  chips,
  label,
  disabled,
  autoFocus,
  action,
  onChip,
}: {
  chips: readonly ChatOnboardingChip[];
  label: string;
  disabled: boolean;
  autoFocus: boolean;
  action?: ReactNode;
  onChip: (chipId: ChatOnboardingChipId) => void;
}) {
  const group = useRef<HTMLDivElement>(null);
  const isFocusChoice = chips.some((chip) => chip.id.startsWith("focus_"));
  const isNameChoice = chips.some((chip) => suggestedOneName(chip.id));

  useEffect(() => {
    // Only recover focus the previous chip group dropped when it unmounted;
    // never pull focus out of the composer or anywhere else.
    const active = typeof document === "undefined" ? null : document.activeElement;
    if (autoFocus && (!active || active === document.body))
      group.current?.querySelector<HTMLButtonElement>("button:enabled")?.focus();
  }, [autoFocus]);

  // Arrow keys move between chips; Tab still leaves the group as usual.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
    const index = buttons.findIndex((node) => node === document.activeElement);
    if (index < 0) return;
    const last = buttons.length - 1;
    const next =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? Math.min(last, index + 1)
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? Math.max(0, index - 1)
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : null;
    if (next === null) return;
    event.preventDefault();
    buttons[next]?.focus();
  };

  return (
    <div
      ref={group}
      role="group"
      aria-label={label}
      data-testid="chat-onboarding-chips"
      onKeyDown={onKeyDown}
      className={cn("mt-2 gap-2 px-1",
        isNameChoice ? "grid grid-cols-2 justify-items-start" : "flex flex-wrap",
        isFocusChoice && "grid grid-cols-3 sm:flex sm:flex-wrap",
      )}
    >
      {action}
      {chips.map((chip) => (
        <button
          key={chip.id}
          type="button"
          disabled={disabled}
          data-chip-id={chip.id}
          onClick={() => onChip(chip.id)}
          className={cn(
            chip.id === "skip" || chip.id === "dont_save" || chip.id === "name_other" ? QUIET_CHIP_CLASS : CHIP_CLASS,
            chip.id === "skip" && !isNameChoice && "col-span-3 basis-full",
            isFocusChoice && chip.id !== "skip" && "justify-center px-2 sm:px-4",
            suggestedOneName(chip.id) && "col-span-2 w-full border-dashed bg-transparent shadow-none",
          )}
        >
          {chip.label}
        </button>
      ))}
    </div>
  );
}

function ConnectActionButton({
  action,
  onConnect,
  gmailConnected,
  disabled,
}: {
  action: ChatOnboardingConnectAction;
  onConnect: (action: ChatOnboardingConnectAction, trigger: HTMLButtonElement) => void;
  gmailConnected: boolean;
  disabled: boolean;
}) {
  const brand = action.kind === "connector" ? action.provider : null;
  if (brand === "gmail" && gmailConnected) {
    return <div role="status" className="mt-1 flex min-h-11 items-center gap-2.5 px-1 text-sm text-muted-foreground">
      <ConnectorBrandMark brand="gmail" size="sm" className="size-4" />
      <span>Gmail connected</span>
      <CheckCircle2 className="size-4 text-[color:var(--app-accent-deep)]" aria-hidden="true" />
    </div>;
  }
  return (
    <div className="mt-1 px-1">
      <button
        type="button"
        disabled={disabled}
        data-testid="chat-onboarding-connect"
        data-connect-kind={action.kind}
        data-connect-target={action.kind === "connector" ? action.provider : action.href}
        onClick={(event) => onConnect(action, event.currentTarget)}
        className={cn(CHIP_CLASS, "gap-2.5 pr-3")}
      >
        {brand ? <ConnectorBrandMark brand={brand} size="sm" className="size-4" /> : null}
        <span>{action.label}</span>
        <ChevronRight className="h-4 w-4 shrink-0 text-[color:var(--app-accent-deep)]" aria-hidden="true" />
      </button>
    </div>
  );
}

function OnboardingTurnView({
  turn,
  animate,
  delayMs,
  timestamp,
  shownAtMs,
  controlsLive,
  busy,
  autoFocusChips,
  renderBubble,
  onShown,
  onChip,
  onCustomName,
  onConnect,
  gmailConnected,
  afterTurn,
  onCompletionShown,
}: {
  turn: ChatOnboardingTurn;
  animate: boolean;
  delayMs: number;
  timestamp: string | undefined;
  shownAtMs: number | undefined;
  controlsLive: boolean;
  busy: boolean;
  autoFocusChips: boolean;
  afterTurn?: ReactNode;
  onCompletionShown?: () => void;
  renderBubble: (message: ChatOnboardingBubbleMessage) => ReactNode;
  onShown: (turnId: string, timeLabel: string, shownAtMs?: number) => void;
  onChip: (chipId: ChatOnboardingChipId) => void;
  onCustomName: (name: string) => void;
  onConnect: (action: ChatOnboardingConnectAction, trigger: HTMLButtonElement) => void;
  gmailConnected: boolean;
}) {
  const typed = animate && turn.role === "assistant";
  const [phase, setPhase] = useState<"waiting" | "streaming" | "done">(
    typed ? (delayMs > 0 ? "waiting" : "streaming") : "done",
  );
  const [extrasReady, setExtrasReady] = useState(!typed);
  const [shownAt] = useState(() => timestamp ?? formatTimeLabel());
  // A turn restamped on remount keeps its first time; a first showing is now.
  const [firstShownAtMs] = useState(() => shownAtMs ?? (timestamp ? undefined : Date.now()));

  useEffect(() => {
    if (phase === "waiting") {
      const timer = window.setTimeout(() => setPhase("streaming"), delayMs);
      return () => window.clearTimeout(timer);
    }
    if (phase === "streaming") {
      // The bubble's hook keeps typing after `done`; this only ends the
      // live-region/streaming posture once the first frame has painted.
      const frame = window.requestAnimationFrame(() => setPhase("done"));
      return () => window.cancelAnimationFrame(frame);
    }
    return undefined;
  }, [phase, delayMs]);

  useEffect(() => {
    if (phase === "waiting") return;
    onShown(turn.id, shownAt, firstShownAtMs);
    if (extrasReady) return;
    const timer = window.setTimeout(() => setExtrasReady(true), estimateTypingMs(turn.text));
    return () => window.clearTimeout(timer);
  }, [phase, extrasReady, onShown, turn.id, turn.text, shownAt, firstShownAtMs]);

  const hasCompletion = Boolean(afterTurn);
  useEffect(() => {
    if (extrasReady && hasCompletion) onCompletionShown?.();
  }, [extrasReady, hasCompletion, onCompletionShown]);

  if (phase === "waiting") return null;
  return (
    <div data-testid="chat-onboarding-turn" data-turn-role={turn.role}>
      {turn.question ? (
        <p className="mb-1 px-1 text-xs text-muted-foreground">
          Question {CHAT_ONBOARDING_QUESTIONS.indexOf(turn.question) + 1} of {CHAT_ONBOARDING_QUESTIONS.length}
        </p>
      ) : turn.chips?.some(chip => chip.id === "save") ? (
        <p className="mb-1 px-1 text-xs text-muted-foreground">Review before saving</p>
      ) : null}
      {renderBubble({
        id: turn.id,
        role: turn.role,
        text: turn.text,
        timestamp: shownAt,
        sentAtMs: firstShownAtMs,
        status: phase === "streaming" ? "streaming" : "done",
        ephemeral: true,
        renderAsPlainAssistantMessage: true,
      })}
      {extrasReady && controlsLive && turn.chips?.length ? (
        <>
          {turn.customName ? (
            <div className="mt-2 px-1">
              <OneNameForm busy={busy} focusOnMount={autoFocusChips} onSave={onCustomName} />
            </div>
          ) : null}
          <ChatOnboardingChips
            chips={turn.chips}
            label={turn.action ? "Continue setup" : "Reply options"}
            action={turn.action ? (
              <ConnectActionButton action={turn.action} onConnect={onConnect} gmailConnected={gmailConnected} disabled={busy} />
            ) : undefined}
            disabled={busy}
            autoFocus={autoFocusChips && !turn.customName}
            onChip={onChip}
          />
          {turn.question ? <p className="mt-1 px-1 text-xs leading-5 text-muted-foreground">{CHAT_ONBOARDING_SKIP_HELP[turn.question]}</p> : null}
        </>
      ) : null}
      {extrasReady ? afterTurn : null}
    </div>
  );
}

export function ChatOnboardingTurns({
  controller,
  slot,
  renderBubble,
  onConnect,
  gmailConnected = false,
  completion,
  onCompletionShown,
}: {
  controller: ChatOnboardingController;
  slot: ChatOnboardingSlot;
  renderBubble: (message: ChatOnboardingBubbleMessage) => ReactNode;
  onConnect: (action: ChatOnboardingConnectAction, trigger: HTMLButtonElement) => void;
  gmailConnected?: boolean;
  completion?: ReactNode;
  onCompletionShown?: () => void;
}) {
  const turns = turnsForSlot(controller.turns, slot);
  // Keyboard continuity: after a chip is chosen, focus moves to the next set.
  const [chipChosen, setChipChosen] = useState(false);
  const [reducedMotion] = useState(prefersReducedMotion);
  if (!turns.length) return null;

  const delays = turnRevealDelays(turns, controller.shownTurns, reducedMotion);
  const views = turns.map((turn, index) => {
    const animate = !reducedMotion && !controller.shownTurns.has(turn.id);
    const delayMs = delays[index] ?? 0;
    const controlsLive = controller.activeControlTurnId === turn.id;
    return (
      <OnboardingTurnView
        key={turn.id}
        turn={turn}
        animate={animate}
        delayMs={delayMs}
        timestamp={controller.shownTurns.get(turn.id)}
        shownAtMs={controller.shownTurnTimes.get(turn.id)}
        controlsLive={controlsLive}
        busy={controller.busy}
        autoFocusChips={controlsLive && chipChosen}
        renderBubble={renderBubble}
        onShown={controller.markShown}
        onChip={(chipId) => {
          setChipChosen(true);
          controller.onChip(turn, chipId);
        }}
        onCustomName={(name) => controller.onCustomName(turn, name)}
        onConnect={(action, trigger) => {
          if (controller.isActiveTurn(turn)) onConnect(action, trigger);
        }}
        gmailConnected={gmailConnected}
        afterTurn={controller.resolved && turn.id === controller.turns.at(-1)?.id ? completion : undefined}
        onCompletionShown={onCompletionShown}
      />
    );
  });
  return <Fragment>{views}</Fragment>;
}

/** A light, dismissible tip for the first few days. Tapping it fills the composer. */
export function ChatOnboardingDailyTip({
  tip,
  onUse,
  onDismiss,
}: {
  tip: string;
  onUse: (prompt: string) => void;
  onDismiss: () => void;
}) {
  return (
    <div
      data-testid="chat-onboarding-daily-tip"
      className="mx-auto flex w-full max-w-2xl items-start gap-1 rounded-2xl border border-[color:var(--profile-pane-hair)] bg-[color:var(--app-card-surface-default)] p-2 text-muted-foreground shadow-[0_2px_10px_rgba(0,0,0,0.04)]"
    >
      <button
        type="button"
        onClick={() => onUse(tip)}
        className="min-h-11 min-w-0 flex-1 rounded-xl px-2 py-1.5 text-left transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60"
      >
        <span data-profile-role="group-label" className="block text-foreground">Tip of the day</span>
        <span data-profile-role="description" className="mt-1 block break-words">Try asking “{tip}”</span>
      </button>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss tip"
        className="grid size-11 shrink-0 place-items-center rounded-xl transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}
