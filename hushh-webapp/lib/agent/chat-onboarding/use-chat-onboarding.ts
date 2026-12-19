"use client";

/**
 * Host hook for One's conversational onboarding.
 *
 * State layers, smallest authority first:
 * - the machine (turns, step, unconfirmed answers) lives in a session-only
 *   in-memory store, so leaving chat for a connect flow and coming back keeps
 *   the conversation, while a reload drops unconfirmed answers (they are
 *   never written to browser storage);
 * - durable progress (question ids answered/skipped, two dates) lives in the
 *   per-person setup record through `PreVaultUserStateService`;
 * - confirmed answers go to encrypted memory, client-side.
 */
import { useCallback, useEffect, useMemo, useRef } from "react";
import { morphyToast } from "@hushh/morphy/ui/toast-utils";
import {
  normalizeOneName,
  parseOneNameAnswer,
  parseOneRenameRequest,
} from "@/lib/agent/one-name-preference";
import { saveOneName } from "@/lib/agent/one-name-preference-writer";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

import {
  acceptsNameAnswer,
  activeControlTurnId,
  reduceChatOnboarding,
  type ChatOnboardingEvent,
  type ChatOnboardingTurn,
} from "@/lib/agent/chat-onboarding/chat-onboarding-machine";
import { useChatOnboardingSession } from "@/lib/agent/chat-onboarding/chat-onboarding-session";
import {
  localCalendarDate,
  pickDailyTip,
  progressFromWire,
  progressToWire,
} from "@/lib/agent/chat-onboarding/chat-onboarding-progress";
import { saveChatOnboardingPreferences } from "@/lib/agent/chat-onboarding/chat-onboarding-preferences";
import type { ChatOnboardingChipId } from "@/lib/agent/chat-onboarding/chat-onboarding-script";
import {
  PreVaultUserStateService,
  type OneChatOnboardingState,
} from "@/lib/services/pre-vault-user-state-service";

export { useChatOnboardingSession };

/** What the event runner needs from the mounted workspace. */
export type ChatOnboardingHost = {
  anchor: () => string | null;
  vault: () => { vaultKey: string | null; vaultOwnerToken: string | null };
  isCurrent: () => boolean;
};

function persistDurable(durable: OneChatOnboardingState): void {
  const owner = useChatOnboardingSession.getState().userId;
  if (!owner) return;
  useChatOnboardingSession.getState().patch({ durable });
  // Best effort: a failed write leaves this session correct, and the next
  // change re-sends the full record (replace, not append).
  void PreVaultUserStateService.syncOneChatOnboarding(owner, durable).catch(() => undefined);
}

/**
 * Apply one event to the session machine and run its effects.
 */
export function runChatOnboardingEvent(
  event: ChatOnboardingEvent,
  host: ChatOnboardingHost,
): void {
  const store = useChatOnboardingSession.getState();
  const result = reduceChatOnboarding(store.machine, event);
  store.patch({ machine: result.state });
  for (const effect of result.effects) {
    if (effect.type === "persist_progress") {
      const current = useChatOnboardingSession.getState().durable;
      persistDurable({
        ...progressToWire(effect.progress),
        // The tip dismissal is owned by the tip, not by the machine.
        tipDismissedOn: current?.tipDismissedOn ?? effect.progress.tipDismissedOn,
      });
    } else {
      const owner = store.userId;
      const { vaultKey, vaultOwnerToken } = host.vault();
      const epoch = snapshotVaultSessionEpoch();
      const currentSave = () => {
        const current = useChatOnboardingSession.getState();
        const keys = host.vault();
        return (
          current.userId === owner &&
          isVaultSessionEpochCurrent(epoch) &&
          keys.vaultKey === vaultKey &&
          keys.vaultOwnerToken === vaultOwnerToken &&
          host.isCurrent()
        );
      };
      const save = !owner
        ? Promise.resolve(false)
        : effect.type === "save_agent_name"
          ? saveOneName({
              userId: owner,
              vaultKey,
              vaultOwnerToken,
              name: effect.name,
              surface: "chat",
              isCurrent: currentSave,
            })
          : saveChatOnboardingPreferences({
              userId: owner,
              vaultKey,
              vaultOwnerToken,
              tone: effect.tone,
              beforeEffect: async () => {
                if (!currentSave()) throw new DOMException("Session changed", "AbortError");
              },
              mayPublish: currentSave,
            });
      void save.catch(() => false).then((ok) => {
        if (useChatOnboardingSession.getState().userId !== owner || !currentSave()) return;
        if (!ok) {
          morphyToast.error(
            effect.type === "save_agent_name"
              ? "Could not save that agent name right now."
              : "Could not save your reply style right now.",
          );
        }
        const activeMachine = useChatOnboardingSession.getState().machine;
        if (activeMachine?.step === "saving" || activeMachine?.step === "saving_name") {
          runChatOnboardingEvent(
            { type: "save_result", ok, anchor: host.anchor(), today: localCalendarDate() },
            host,
          );
        }
      });
    }
  }
}

export type ChatOnboardingController = {
  /** Owner progress is loaded and personality onboarding is finished or not due. */
  resolved: boolean;
  /** Onboarding turns to render (empty when there is nothing to show). */
  turns: readonly ChatOnboardingTurn[];
  /** The one assistant turn whose controls are live, if any. */
  activeControlTurnId: string | null;
  isActiveTurn: (turn: ChatOnboardingTurn) => boolean;
  shownTurns: ReadonlyMap<string, string>;
  shownTurnTimes: ReadonlyMap<string, number>;
  markShown: (turnId: string, timeLabel: string, shownAtMs?: number) => void;
  /** True while a save to memory is in flight: chips are inert. */
  busy: boolean;
  onChip: (turn: ChatOnboardingTurn, chipId: ChatOnboardingChipId) => void;
  onCustomName: (turn: ChatOnboardingTurn, name: string) => void;
  /**
   * The main composer's text while the name question is open. `answered` means
   * it was taken as the name (the composer is cleared and nothing goes to
   * One), `busy` means a name is already saving (keep the draft, send
   * nothing), `ignored` means it is an ordinary message.
   */
  answerNameFromText: (text: string) => "answered" | "busy" | "ignored";
  /** Tip-of-the-day starter for the first few days after onboarding. */
  dailyTip: string | null;
  dismissDailyTip: () => void;
};

export function useChatOnboarding(input: {
  userId: string | undefined;
  displayName: string;
  vaultKey: string | null;
  vaultOwnerToken: string | null;
  isVaultUnlocked: boolean;
  /** The one-time post-setup signal: only a new person starts onboarding. */
  startSignal: boolean;
  messages: readonly { id: string }[];
  conversationId: string | null;
  /** Starters already on screen, so the tip teaches something new. */
  visiblePrompts: readonly string[];
}): ChatOnboardingController {
  const session = useChatOnboardingSession();
  const userId = input.userId ?? null;

  const latest = useRef(input);
  // Declared before every other effect, so each one reads this render's input.
  useEffect(() => {
    latest.current = input;
  });
  const anchor = useCallback(() => {
    const list = latest.current.messages.filter((message) => message.id !== "agent-greeting");
    return list.at(-1)?.id ?? null;
  }, []);

  // A different signed-in person never inherits another's onboarding.
  useEffect(() => {
    if (useChatOnboardingSession.getState().userId !== userId) {
      useChatOnboardingSession.getState().reset(userId);
    }
  }, [userId]);

  const host = useMemo<ChatOnboardingHost>(
    () => ({
      anchor,
      vault: () => ({
        vaultKey: latest.current.vaultKey,
        vaultOwnerToken: latest.current.vaultOwnerToken,
      }),
      isCurrent: () => latest.current.isVaultUnlocked &&
        latest.current.userId === useChatOnboardingSession.getState().userId,
    }),
    [anchor],
  );
  const dispatch = useCallback(
    (event: ChatOnboardingEvent) => runChatOnboardingEvent(event, host),
    [host],
  );

  // Read the durable record once per person.
  useEffect(() => {
    if (!userId || session.userId !== userId || session.durable !== undefined) return;
    let active = true;
    let inFlight = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let backoff = 5000;
    const load = () => {
      const current = useChatOnboardingSession.getState();
      if (!active || inFlight || current.userId !== userId || current.durable !== undefined) return;
      clearTimeout(retryTimer);
      inFlight = true;
      void PreVaultUserStateService.bootstrapState(userId)
        .then((state) => {
          if (active && useChatOnboardingSession.getState().userId === userId) {
            useChatOnboardingSession.getState().patch({ durable: state.oneChatOnboarding });
          }
        })
        .catch(() => {
          // Never treat a failed read as completed onboarding, but do not leave
          // discovery disabled forever after a transient bootstrap failure.
          if (active) {
            retryTimer = setTimeout(load, backoff);
            backoff = Math.min(backoff * 2, 30_000);
          }
        })
        .finally(() => { inFlight = false; });
    };
    const resume = () => { if (document.visibilityState === "visible") load(); };
    load();
    window.addEventListener("online", load);
    document.addEventListener("visibilitychange", resume);
    return () => {
      active = false;
      clearTimeout(retryTimer);
      window.removeEventListener("online", load);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [userId, session.userId, session.durable]);

  // Start (new person, right after setup) or resume (unfinished, any device).
  const ready = Boolean(userId && input.isVaultUnlocked && session.userId === userId);
  useEffect(() => {
    if (!ready || session.machine || session.durable === undefined) return;
    if (session.durable === null) {
      if (!input.startSignal) return;
      dispatch({
        type: "start",
        displayName: input.displayName,
        anchor: anchor(),
      });
      return;
    }
    if (session.durable.status !== "in_progress") return;
    dispatch({
      type: "resume",
      progress: progressFromWire(session.durable),
      anchor: anchor(),
      today: localCalendarDate(),
    });
  }, [ready, session.machine, session.durable, input.startSignal, input.displayName, anchor, dispatch]);

  // Remember which conversation the onboarding lives in, once it has an id.
  const hasTurns = Boolean(session.machine?.turns.length);
  useEffect(() => {
    if (hasTurns && !session.homeConversationId && input.conversationId) {
      useChatOnboardingSession.getState().patch({ homeConversationId: input.conversationId });
    }
  }, [hasTurns, session.homeConversationId, input.conversationId]);

  const isActiveTurn = useCallback((turn: ChatOnboardingTurn) => {
    const current = useChatOnboardingSession.getState();
    return Boolean(latest.current.isVaultUnlocked && current.userId === latest.current.userId &&
      (!current.homeConversationId || current.homeConversationId === latest.current.conversationId) &&
      current.machine?.turns.at(-1) === turn && activeControlTurnId(current.machine) === turn.id);
  }, []);
  const onChip = useCallback(
    (turn: ChatOnboardingTurn, chipId: ChatOnboardingChipId) => {
      if (!isActiveTurn(turn) || !turn.chips?.some(chip => chip.id === chipId)) return;
      dispatch({ type: "chip", chipId, anchor: anchor(), today: localCalendarDate() });
    },
    [anchor, dispatch, isActiveTurn],
  );

  const onCustomName = useCallback((turn: ChatOnboardingTurn, name: string) => {
    const normalized = normalizeOneName(name);
    const machine = useChatOnboardingSession.getState().machine;
    if (!normalized || !acceptsNameAnswer(machine) || !isActiveTurn(turn)) return;
    dispatch({ type: "custom_name", name: normalized, anchor: anchor() });
  }, [anchor, dispatch, isActiveTurn]);

  const answerNameFromText = useCallback((text: string): "answered" | "busy" | "ignored" => {
    const machine = useChatOnboardingSession.getState().machine;
    if (machine?.step === "saving_name") return "busy";
    const turn = machine?.turns.at(-1);
    if (!machine || !turn || !acceptsNameAnswer(machine) || !isActiveTurn(turn)) return "ignored";
    const name = parseOneRenameRequest(text) ?? parseOneNameAnswer(text);
    if (!name) return "ignored";
    dispatch({ type: "custom_name", name, anchor: anchor() });
    return "answered";
  }, [anchor, dispatch, isActiveTurn]);

  const today = localCalendarDate();
  const dailyTip = useMemo(
    () => (ready && !session.machine?.turns.length
      ? pickDailyTip(session.durable ?? null, today, input.visiblePrompts)
      : null),
    [ready, session.machine, session.durable, today, input.visiblePrompts],
  );

  const dismissDailyTip = useCallback(() => {
    const current = useChatOnboardingSession.getState().durable;
    if (!current) return;
    persistDurable({ ...current, tipDismissedOn: localCalendarDate() });
  }, []);

  const otherConversation = session.homeConversationId !== null &&
    input.conversationId !== session.homeConversationId;
  const visible = ready && !otherConversation ? session.machine : null;
  return {
    resolved: ready && session.durable !== undefined && (session.machine
      ? session.machine.step === "done"
      : session.durable?.status === "completed" || (session.durable === null && !input.startSignal)),
    turns: visible?.turns ?? [],
    activeControlTurnId: activeControlTurnId(visible),
    isActiveTurn,
    shownTurns: session.shownTurns,
    shownTurnTimes: session.shownTurnTimes,
    markShown: session.markShown,
    busy: visible?.step === "saving" || visible?.step === "saving_name",
    onChip,
    onCustomName,
    answerNameFromText,
    dailyTip,
    dismissDailyTip,
  };
}
