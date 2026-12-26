"use client";

/**
 * One's 2-beat generative A2UI onboarding conversation.
 *
 * Assistant turns progressively reveal over ~200-240ms (reduced-motion safe)
 * and mount high-craft Morphy-One A2UI cards (`rounded-[18px]` outer card,
 * concentric `rounded-[12px]` inner controls, `0ms` optimistic selection).
 */
import { Capacitor } from "@capacitor/core";
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useConsentNotificationState } from "@/components/consent/notification-provider";
import { Bell, CheckCircle2, ChevronRight, X } from "@/components/icons";
import { ConnectorBrandMark } from "@/components/agent/connector-brand-mark";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import type { ChatOnboardingController } from "@/lib/agent/chat-onboarding/use-chat-onboarding";
import type { ChatOnboardingTurn } from "@/lib/agent/chat-onboarding/chat-onboarding-machine";
import {
  ONE_NAME_QUESTION,
  suggestedOneName,
  type ChatOnboardingChip,
  type ChatOnboardingChipId,
  type ChatOnboardingConnectAction,
} from "@/lib/agent/chat-onboarding/chat-onboarding-script";
import { normalizeOneName, ONE_NAME_MAX_LENGTH } from "@/lib/agent/one-name-preference";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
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

/** Crisp ~180-250ms generative reveal cadence so first-run feels alive and snappy. */
export function estimateTypingMs(text: string): number {
  return Math.max(180, Math.min(250, Math.round(text.length * 2.2)));
}

/** Consecutive new assistant turns reveal one after another, never overlapping. */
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
    if (typed) elapsed += estimateTypingMs(turn.text) + 60;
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

function handleArrowKeyNavigation(event: KeyboardEvent<HTMLElement>) {
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) {
    return;
  }
  const buttons = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"),
  );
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
}

const CHIP_CLASS =
  "inline-flex min-h-11 max-w-full items-center rounded-[12px] border border-[color:var(--app-glass-border)] bg-[color:var(--app-glass-surface)] px-4 py-2.5 text-left text-sm font-medium leading-5 text-foreground shadow-[var(--app-glass-shadow)] transition-colors duration-150 hover:bg-[color:var(--app-shell-surface-bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60 active:duration-0 active:opacity-85 disabled:pointer-events-none disabled:opacity-60";
const QUIET_CHIP_CLASS =
  "inline-flex min-h-11 items-center rounded-[10px] px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.05] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60 active:duration-0 disabled:pointer-events-none disabled:opacity-60";

function OnboardingNameA2uiCard({
  chips,
  customExpanded,
  disabled,
  autoFocus,
  onChip,
  onCustomName,
}: {
  chips: readonly ChatOnboardingChip[];
  customExpanded: boolean;
  disabled: boolean;
  autoFocus: boolean;
  onChip: (chipId: ChatOnboardingChipId) => void;
  onCustomName: (name: string) => void;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const [showCustomField, setShowCustomField] = useState(customExpanded);
  const [customValue, setCustomValue] = useState("");
  const [invalid, setInvalid] = useState(false);

  useEffect(() => {
    if (customExpanded) setShowCustomField(true);
  }, [customExpanded]);

  useEffect(() => {
    if (showCustomField) {
      inputRef.current?.focus();
      return;
    }
    const active = typeof document === "undefined" ? null : document.activeElement;
    if (autoFocus && (!active || active === document.body)) {
      cardRef.current?.querySelector<HTMLButtonElement>("button:enabled")?.focus();
    }
  }, [autoFocus, showCustomField]);

  const presetChips = chips.filter((chip) => Boolean(suggestedOneName(chip.id)));
  const hasCustomTrigger = chips.some((chip) => chip.id === "name_other");
  const skipChip = chips.find((chip) => chip.id === "skip");

  const handleSubmitCustom = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled) return;
    const normalized = normalizeOneName(customValue);
    setInvalid(!normalized);
    if (normalized) onCustomName(normalized);
  };

  return (
    <div
      ref={cardRef}
      role="group"
      aria-label="Choose a name for your private agent"
      data-testid="chat-onboarding-name-card"
      onKeyDown={handleArrowKeyNavigation}
      className="mt-2.5 w-full max-w-md rounded-[18px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default)] p-3.5 shadow-[0_2px_10px_rgba(0,0,0,0.04)]"
    >
      {/* No step counter: a first hello is a conversation, not a survey. */}
      <div className="flex items-center justify-end gap-2">
        {skipChip ? (
          <button
            type="button"
            disabled={disabled}
            data-chip-id="skip"
            onClick={() => onChip("skip")}
            className={QUIET_CHIP_CLASS}
          >
            {skipChip.label}
          </button>
        ) : null}
      </div>

      <p className="mt-1 text-[14.5px] font-semibold leading-5 text-foreground">
        {ONE_NAME_QUESTION}
      </p>

      {presetChips.length > 0 ? (
        <div className="mt-3 grid grid-cols-2 gap-2">
          {presetChips.map((chip) => (
            <button
              key={chip.id}
              type="button"
              disabled={disabled}
              data-chip-id={chip.id}
              onClick={() => onChip(chip.id)}
              className="relative isolate flex min-h-11 items-center justify-center overflow-hidden rounded-[12px] border border-[color:var(--app-glass-border)] bg-[color:var(--app-glass-surface)] px-3 py-2 text-[13.5px] font-semibold text-foreground transition-colors duration-150 hover:bg-[color:var(--app-shell-surface-bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60 active:duration-0 active:opacity-85 disabled:pointer-events-none disabled:opacity-60"
            >
              <span>{chip.label}</span>
              <MaterialRipple variant="none" effect="fade" disableHover />
            </button>
          ))}
        </div>
      ) : null}

      {showCustomField ? (
        <form className="mt-2.5 grid gap-2" onSubmit={handleSubmitCustom}>
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={inputId} className="text-xs font-medium text-foreground">
              Name for your private agent
            </label>
            <span
              data-testid="chat-onboarding-name-counter"
              aria-live="polite"
              className="text-[11px] tabular-nums text-muted-foreground"
            >
              {customValue.length}/{ONE_NAME_MAX_LENGTH}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Input
              ref={inputRef}
              id={inputId}
              value={customValue}
              onChange={(event) => {
                setCustomValue(event.target.value.slice(0, ONE_NAME_MAX_LENGTH));
                setInvalid(false);
              }}
              maxLength={ONE_NAME_MAX_LENGTH}
              placeholder="e.g. Jarvis"
              autoComplete="off"
              aria-invalid={invalid}
              aria-describedby={invalid ? `${inputId}-error` : undefined}
              disabled={disabled}
              className="h-10 rounded-[12px]"
            />
            <Button
              type="submit"
              disabled={disabled || !customValue.trim()}
              className="h-10 shrink-0 rounded-[12px] px-3.5"
            >
              Save name
            </Button>
          </div>
          {invalid ? (
            <p id={`${inputId}-error`} role="alert" className="text-xs text-destructive">
              Use up to {ONE_NAME_MAX_LENGTH} letters, numbers, spaces, apostrophes, periods, or hyphens.
            </p>
          ) : null}
        </form>
      ) : hasCustomTrigger ? (
        <button
          type="button"
          disabled={disabled}
          data-chip-id="name_other"
          onClick={() => {
            setShowCustomField(true);
            onChip("name_other");
          }}
          className="mt-2 flex min-h-10 w-full items-center justify-between rounded-[12px] border border-dashed border-[color:var(--app-glass-border)] px-3 py-2 text-left text-[13px] font-medium text-muted-foreground transition-colors duration-150 hover:border-foreground/20 hover:bg-foreground/[0.03] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60 active:duration-0"
        >
          <span>Custom name</span>
          <span aria-hidden="true" className="text-[11px] tabular-nums text-muted-foreground/80">
            Up to {ONE_NAME_MAX_LENGTH} chars
          </span>
        </button>
      ) : null}
    </div>
  );
}

function OnboardingToneA2uiCard({
  chips,
  disabled,
  autoFocus,
  onChip,
}: {
  chips: readonly ChatOnboardingChip[];
  disabled: boolean;
  autoFocus: boolean;
  onChip: (chipId: ChatOnboardingChipId) => void;
}) {
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const active = typeof document === "undefined" ? null : document.activeElement;
    if (autoFocus && (!active || active === document.body)) {
      cardRef.current?.querySelector<HTMLButtonElement>("button:enabled")?.focus();
    }
  }, [autoFocus]);

  const toneOptions = chips.filter((chip) => chip.id.startsWith("tone_"));
  const skipChip = chips.find((chip) => chip.id === "skip");

  return (
    <div
      ref={cardRef}
      role="group"
      aria-label="Choose your reply style"
      data-testid="chat-onboarding-tone-card"
      onKeyDown={handleArrowKeyNavigation}
      className="mt-2.5 w-full max-w-md rounded-[18px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default)] p-3.5 shadow-[0_2px_10px_rgba(0,0,0,0.04)]"
    >
      {/* No step counter: a first hello is a conversation, not a survey. */}
      <div className="flex items-center justify-end gap-2">
        {skipChip ? (
          <button
            type="button"
            disabled={disabled}
            data-chip-id="skip"
            onClick={() => onChip("skip")}
            className={QUIET_CHIP_CLASS}
          >
            {skipChip.label}
          </button>
        ) : null}
      </div>

      <div className="mt-2 grid gap-2">
        {toneOptions.map((chip) => (
          <button
            key={chip.id}
            type="button"
            disabled={disabled}
            data-chip-id={chip.id}
            onClick={() => onChip(chip.id)}
            className="relative isolate flex min-h-[56px] w-full items-center justify-between gap-3 overflow-hidden rounded-[12px] border border-[color:var(--app-glass-border)] bg-[color:var(--app-glass-surface)] px-3.5 py-2.5 text-left transition-colors duration-150 hover:bg-[color:var(--app-shell-surface-bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60 active:duration-0 active:opacity-85 disabled:pointer-events-none disabled:opacity-60"
          >
            <span className="min-w-0 flex-1">
              <span className="block text-[13.5px] font-semibold leading-5 text-foreground">
                {chip.label}
              </span>
              {chip.subtitle ? (
                <span className="mt-0.5 block text-[12px] leading-4 text-muted-foreground">
                  {chip.subtitle}
                </span>
              ) : null}
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground/75" aria-hidden="true" />
            <MaterialRipple variant="none" effect="fade" disableHover />
          </button>
        ))}
      </div>

    </div>
  );
}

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

  useEffect(() => {
    const active = typeof document === "undefined" ? null : document.activeElement;
    if (autoFocus && (!active || active === document.body)) {
      group.current?.querySelector<HTMLButtonElement>("button:enabled")?.focus();
    }
  }, [autoFocus]);

  const isFocusGrid = chips.some((chip) => chip.id.startsWith("focus_"));
  const primaryChips = chips.filter((chip) => chip.id !== "skip" && chip.id !== "dont_save");
  const quietChips = chips.filter((chip) => chip.id === "skip" || chip.id === "dont_save");

  return (
    <div
      ref={group}
      role="group"
      aria-label={label}
      data-testid="chat-onboarding-chips"
      onKeyDown={handleArrowKeyNavigation}
      className={cn(
        "mt-2 gap-2 px-1",
        isFocusGrid ? "grid w-full grid-cols-3 sm:flex sm:flex-wrap" : "flex flex-wrap",
      )}
    >
      {action}
      {primaryChips.map((chip) => (
        <button
          key={chip.id}
          type="button"
          disabled={disabled}
          data-chip-id={chip.id}
          onClick={() => onChip(chip.id)}
          className={cn(
            CHIP_CLASS,
            isFocusGrid && "w-full justify-center px-2 sm:w-auto sm:justify-start sm:px-4",
          )}
        >
          {chip.label}
        </button>
      ))}
      {quietChips.length > 0 ? (
        <div className={cn("flex flex-wrap gap-2", isFocusGrid ? "col-span-3 sm:basis-full" : "basis-full")}>
          {quietChips.map((chip) => (
            <button
              key={chip.id}
              type="button"
              disabled={disabled}
              data-chip-id={chip.id}
              onClick={() => onChip(chip.id)}
              className={QUIET_CHIP_CLASS}
            >
              {chip.label}
            </button>
          ))}
        </div>
      ) : null}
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
    return (
      <div role="status" className="mt-1 flex min-h-11 items-center gap-2.5 px-1 text-sm text-muted-foreground">
        <ConnectorBrandMark brand="gmail" size="sm" className="size-4" />
        <span>Gmail connected</span>
        <CheckCircle2 className="size-4 text-[color:var(--app-accent-deep)]" aria-hidden="true" />
      </div>
    );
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
  const revealDurationMs = estimateTypingMs(turn.text);
  const [phase, setPhase] = useState<"waiting" | "streaming" | "done">(
    typed ? (delayMs > 0 ? "waiting" : "streaming") : "done",
  );
  const [revealedChars, setRevealedChars] = useState(typed ? Math.min(18, turn.text.length) : turn.text.length);
  const [extrasReady, setExtrasReady] = useState(!typed);
  const [shownAt] = useState(() => timestamp ?? formatTimeLabel());
  const [firstShownAtMs] = useState(() => shownAtMs ?? (timestamp ? undefined : Date.now()));

  useEffect(() => {
    if (phase === "waiting") {
      const timer = window.setTimeout(() => setPhase("streaming"), delayMs);
      return () => window.clearTimeout(timer);
    }
    if (phase === "streaming") {
      const startedAt = Date.now();
      const total = turn.text.length;
      const stepMs = 40;
      const interval = window.setInterval(() => {
        const elapsed = Date.now() - startedAt;
        if (elapsed >= revealDurationMs) {
          window.clearInterval(interval);
          setRevealedChars(total);
          setPhase("done");
          setExtrasReady(true);
          return;
        }
        const ratio = Math.min(1, elapsed / revealDurationMs);
        const nextCount = Math.max(18, Math.ceil(total * ratio));
        // Snap cleanly to the nearest word boundary when possible so words do not jitter.
        const nextSpace = turn.text.indexOf(" ", nextCount);
        setRevealedChars(nextSpace > 0 && nextSpace - nextCount <= 10 ? nextSpace : nextCount);
      }, stepMs);
      return () => window.clearInterval(interval);
    }
    setRevealedChars(turn.text.length);
    return undefined;
  }, [phase, delayMs, revealDurationMs, turn.text]);

  useEffect(() => {
    if (phase === "waiting") return;
    onShown(turn.id, shownAt, firstShownAtMs);
  }, [phase, onShown, turn.id, shownAt, firstShownAtMs]);

  const hasCompletion = Boolean(afterTurn);
  useEffect(() => {
    if (extrasReady && hasCompletion) onCompletionShown?.();
  }, [extrasReady, hasCompletion, onCompletionShown]);

  if (phase === "waiting") return null;

  const displayedText = phase === "streaming" ? turn.text.slice(0, revealedChars) : turn.text;

  return (
    <div data-testid="chat-onboarding-turn" data-turn-role={turn.role}>
      {renderBubble({
        id: turn.id,
        role: turn.role,
        text: displayedText,
        timestamp: shownAt,
        sentAtMs: firstShownAtMs,
        status: phase === "streaming" ? "streaming" : "done",
        ephemeral: true,
        renderAsPlainAssistantMessage: true,
      })}
      {extrasReady && controlsLive && turn.chips?.length ? (
        turn.question === "name" ? (
          <OnboardingNameA2uiCard
            chips={turn.chips}
            customExpanded={Boolean(turn.customName)}
            disabled={busy}
            autoFocus={autoFocusChips}
            onChip={onChip}
            onCustomName={onCustomName}
          />
        ) : turn.question === "tone" ? (
          <OnboardingToneA2uiCard
            chips={turn.chips}
            disabled={busy}
            autoFocus={autoFocusChips}
            onChip={onChip}
          />
        ) : (
          <ChatOnboardingChips
            chips={turn.chips}
            label={turn.action ? "Continue setup" : "Reply options"}
            action={
              turn.action ? (
                <ConnectActionButton
                  action={turn.action}
                  onConnect={onConnect}
                  gmailConnected={gmailConnected}
                  disabled={busy}
                />
              ) : undefined
            }
            disabled={busy}
            autoFocus={autoFocusChips}
            onChip={onChip}
          />
        )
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
        afterTurn={
          controller.resolved && turn.id === controller.turns.at(-1)?.id ? completion : undefined
        }
        onCompletionShown={onCompletionShown}
      />
    );
  });
  return <Fragment>{views}</Fragment>;
}

const ONBOARDING_NOTIFICATION_DISMISS_PREFIX = "hushh:onboarding-notification-card-dismissed:v1:";

function readOnboardingNotificationDismissed(userId: string | null | undefined): boolean {
  if (typeof window === "undefined") return false;
  try {
    return (
      window.localStorage.getItem(
        `${ONBOARDING_NOTIFICATION_DISMISS_PREFIX}${userId?.trim() || "signed-in"}`,
      ) === "1"
    );
  } catch {
    return false;
  }
}

function persistOnboardingNotificationDismissed(userId: string | null | undefined): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      `${ONBOARDING_NOTIFICATION_DISMISS_PREFIX}${userId?.trim() || "signed-in"}`,
      "1",
    );
  } catch {
    // Session state still dismisses cleanly when storage is restricted.
  }
}

/**
 * Compact, non-invasive, dismissible inline A2UI notification card shown in the
 * closing beat of Chat Onboarding when push notifications are supported and
 * permission is still `"default"` (undecided).
 */
export function ChatOnboardingNotificationCard({
  userId,
}: {
  userId?: string | null;
}) {
  const consentNotification = useConsentNotificationState();
  const isNative = Capacitor.isNativePlatform();
  const [dismissed, setDismissed] = useState(() => readOnboardingNotificationDismissed(userId));
  const [requesting, setRequesting] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">(() => {
    if (isNative) {
      if (consentNotification?.deliveryMode === "push_active") return "granted";
      if (consentNotification?.deliveryMode === "push_blocked") return "denied";
      return "default";
    }
    if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
    return Notification.permission;
  });

  useEffect(() => {
    setDismissed(readOnboardingNotificationDismissed(userId));
  }, [userId]);

  useEffect(() => {
    if (isNative) {
      if (consentNotification?.deliveryMode === "push_active") setPermission("granted");
      else if (consentNotification?.deliveryMode === "push_blocked") setPermission("denied");
      return;
    }
    if (typeof window === "undefined" || !("Notification" in window)) {
      setPermission("unsupported");
      return;
    }
    setPermission(Notification.permission);
  }, [consentNotification?.deliveryMode, isNative]);

  const handleDismiss = useCallback(() => {
    persistOnboardingNotificationDismissed(userId);
    setDismissed(true);
  }, [userId]);

  const handleAllow = useCallback(async () => {
    if (requesting) return;
    setRequesting(true);
    try {
      if (isNative) {
        consentNotification?.retryPushRegistration?.();
        persistOnboardingNotificationDismissed(userId);
        setDismissed(true);
        return;
      }
      if (typeof window !== "undefined" && "Notification" in window) {
        const result = await Notification.requestPermission();
        setPermission(result);
        if (result === "granted") {
          consentNotification?.retryPushRegistration?.();
        }
      }
      persistOnboardingNotificationDismissed(userId);
      setDismissed(true);
    } catch {
      setDismissed(true);
    } finally {
      setRequesting(false);
    }
  }, [consentNotification, isNative, requesting, userId]);

  if (dismissed || permission !== "default") return null;

  return (
    <div
      data-testid="chat-onboarding-notification-card"
      className="mt-3 w-full max-w-md rounded-[18px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default)] p-3.5 shadow-[0_2px_10px_rgba(0,0,0,0.04)]"
    >
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-[12px] bg-[color:var(--app-accent)]/12 text-[color:var(--app-accent)]">
          <Bell className="size-[18px]" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[14px] font-semibold leading-5 text-foreground">
            Stay in the loop when you step away
          </p>
          <p className="mt-0.5 text-[12.5px] leading-[18px] text-muted-foreground">
            Get a quiet heads-up when background work finishes or someone asks for your information.
          </p>
        </div>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2">
        <button
          type="button"
          disabled={requesting}
          onClick={handleDismiss}
          className="relative isolate flex min-h-10 items-center justify-center overflow-hidden rounded-[12px] border border-[color:var(--app-glass-border)] bg-transparent px-3 py-2 text-[13px] font-medium text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.045] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60 active:duration-0"
        >
          <span>Not now</span>
          <MaterialRipple variant="none" effect="fade" disableHover />
        </button>
        <button
          type="button"
          disabled={requesting}
          onClick={() => void handleAllow()}
          className="relative isolate flex min-h-10 items-center justify-center overflow-hidden rounded-[12px] bg-[color:var(--app-accent)] px-3 py-2 text-[13px] font-semibold text-[color:var(--app-accent-fg)] shadow-[inset_0_1px_0_rgba(255,255,255,0.22)] transition-opacity duration-150 hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60 active:duration-0 active:opacity-85 disabled:opacity-60"
        >
          <span>Allow notifications</span>
          <MaterialRipple variant="none" effect="fade" disableHover />
        </button>
      </div>
    </div>
  );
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
        <span data-profile-role="group-label" className="block text-foreground">
          Tip of the day
        </span>
        <span data-profile-role="description" className="mt-1 block break-words">
          Try asking “{tip}”
        </span>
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
