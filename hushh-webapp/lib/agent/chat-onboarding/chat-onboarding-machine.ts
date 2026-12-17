/**
 * Pure 2-beat state machine for One's conversational onboarding.
 *
 * Beat 1 (`name`): choose or enter a name for One (`<= 16` chars), saved automatically.
 * Beat 2 (`tone`): choose a communication style, auto-saved immediately to encrypted
 * memory / `style.md` with zero manual confirmation step.
 *
 * Legacy persisted progress (such as sessions stored at an older `"focus"` or
 * `"confirm"` step) migrates cleanly without crashing.
 */
import {
  CHAT_ONBOARDING_QUESTIONS,
  CHAT_ONBOARDING_SKIP_LABEL,
  CHAT_ONBOARDING_TONE_LABEL,
  DONE_TEXT,
  SAVED_TEXT,
  SAVE_FAILED_TEXT,
  nameChips,
  resumeQuestionText,
  suggestedOneName,
  toneChips,
  toneQuestionText,
  welcomeText,
  type ChatOnboardingChip,
  type ChatOnboardingChipId,
  type ChatOnboardingConnectAction,
  type ChatOnboardingQuestionId,
  type ChatOnboardingQuestionStatus,
  type ChatOnboardingTone,
} from "@/lib/agent/chat-onboarding/chat-onboarding-script";

export type ChatOnboardingProgress = {
  version: 1;
  status: "in_progress" | "completed";
  questions: Record<ChatOnboardingQuestionId, ChatOnboardingQuestionStatus>;
  /** Local calendar date (YYYY-MM-DD) the flow finished; drives the daily tip. */
  completedOn: string | null;
  /** Local calendar date the person last dismissed the daily tip. */
  tipDismissedOn: string | null;
};

export type ChatOnboardingStep =
  | "name"
  | "name_typing"
  | "saving_name"
  | "name_save_failed"
  | "focus"
  | "focus_action"
  | "tone"
  | "confirm"
  | "saving"
  | "save_failed"
  | "done";

/** Steps at which the name question is open and a typed name answers it. */
const NAME_ANSWER_STEPS: ReadonlySet<ChatOnboardingStep> = new Set([
  "name",
  "name_typing",
  "name_save_failed",
]);

export function acceptsNameAnswer(state: ChatOnboardingState | null): boolean {
  return state !== null && NAME_ANSWER_STEPS.has(state.step);
}

export type ChatOnboardingTurn = {
  id: string;
  role: "assistant" | "user";
  text: string;
  anchor: string | null;
  chips?: ChatOnboardingChip[];
  question?: ChatOnboardingQuestionId;
  action?: ChatOnboardingConnectAction;
  customName?: true;
};

export type ChatOnboardingState = {
  progress: ChatOnboardingProgress;
  step: ChatOnboardingStep;
  draft: { agentName: string | null; tone: ChatOnboardingTone | null };
  turns: ChatOnboardingTurn[];
  seq: number;
};

export type ChatOnboardingEffect =
  | { type: "persist_progress"; progress: ChatOnboardingProgress }
  | { type: "save_agent_name"; name: string }
  | { type: "save_tone"; tone: ChatOnboardingTone };

export type ChatOnboardingEvent =
  | { type: "start"; displayName: string; anchor: string | null }
  | {
      type: "resume";
      progress: ChatOnboardingProgress;
      anchor: string | null;
      today: string;
    }
  | { type: "chip"; chipId: ChatOnboardingChipId; anchor: string | null; today: string }
  | { type: "custom_name"; name: string; anchor: string | null }
  | { type: "save_result"; ok: boolean; anchor: string | null; today: string };

export type ChatOnboardingResult = {
  state: ChatOnboardingState;
  effects: ChatOnboardingEffect[];
};

export function newChatOnboardingProgress(): ChatOnboardingProgress {
  return {
    version: 1,
    status: "in_progress",
    questions: { name: "pending", tone: "pending" },
    completedOn: null,
    tipDismissedOn: null,
  };
}

export function firstPendingQuestion(
  progress: ChatOnboardingProgress,
): ChatOnboardingQuestionId | null {
  return CHAT_ONBOARDING_QUESTIONS.find((id) => progress.questions[id] === "pending") ?? null;
}

function emptyState(progress: ChatOnboardingProgress): ChatOnboardingState {
  return { progress, step: "done", draft: { agentName: null, tone: null }, turns: [], seq: 0 };
}

function pushTurn(
  state: ChatOnboardingState,
  turn: Omit<ChatOnboardingTurn, "id">,
): ChatOnboardingState {
  const seq = state.seq + 1;
  return { ...state, seq, turns: [...state.turns, { ...turn, id: `onboarding-${seq}` }] };
}

function mark(
  progress: ChatOnboardingProgress,
  question: ChatOnboardingQuestionId,
  status: ChatOnboardingQuestionStatus,
): ChatOnboardingProgress {
  return { ...progress, questions: { ...progress.questions, [question]: status } };
}

function complete(progress: ChatOnboardingProgress, today: string): ChatOnboardingProgress {
  return { ...progress, status: "completed", completedOn: progress.completedOn ?? today };
}

function askQuestion(
  state: ChatOnboardingState,
  question: ChatOnboardingQuestionId,
  text: string,
  anchor: string | null,
): ChatOnboardingState {
  const chips = question === "name" ? nameChips() : toneChips();
  return pushTurn({ ...state, step: question }, { role: "assistant", text, anchor, chips, question });
}

function commitAgentName(
  state: ChatOnboardingState,
  name: string,
  anchor: string | null,
): ChatOnboardingResult {
  const progress = mark(state.progress, "name", "answered");
  const withUser = pushTurn(
    { ...state, progress, draft: { ...state.draft, agentName: name } },
    { role: "user", text: name, anchor },
  );
  const next = askQuestion(withUser, "tone", toneQuestionText(name, false), anchor);
  return {
    state: next,
    effects: [
      { type: "save_agent_name", name },
      { type: "persist_progress", progress },
    ],
  };
}

function skipQuestion(
  state: ChatOnboardingState,
  question: ChatOnboardingQuestionId,
  anchor: string | null,
  today: string,
): ChatOnboardingResult {
  let progress = mark(state.progress, question, "skipped");
  let next = pushTurn({ ...state, progress }, { role: "user", text: CHAT_ONBOARDING_SKIP_LABEL, anchor });
  if (question === "name") {
    next = askQuestion(next, "tone", toneQuestionText(null, true), anchor);
    return { state: next, effects: [{ type: "persist_progress", progress }] };
  }
  progress = complete(progress, today);
  next = pushTurn(
    { ...next, progress, step: "done", draft: { agentName: null, tone: null } },
    { role: "assistant", text: DONE_TEXT, anchor },
  );
  return { state: next, effects: [{ type: "persist_progress", progress }] };
}

function commitTone(
  state: ChatOnboardingState,
  tone: ChatOnboardingTone,
  anchor: string | null,
  today: string,
): ChatOnboardingResult {
  const progress = complete(mark(state.progress, "tone", "answered"), today);
  let next = pushTurn(
    { ...state, progress, step: "done", draft: { agentName: null, tone: null } },
    { role: "user", text: CHAT_ONBOARDING_TONE_LABEL[tone], anchor },
  );
  next = pushTurn(next, { role: "assistant", text: SAVED_TEXT, anchor });
  return {
    state: next,
    effects: [
      { type: "save_tone", tone },
      { type: "persist_progress", progress },
    ],
  };
}

export function reduceChatOnboarding(
  state: ChatOnboardingState | null,
  event: ChatOnboardingEvent,
): ChatOnboardingResult {
  if (event.type === "start") {
    const progress = newChatOnboardingProgress();
    const next = pushTurn(
      { ...emptyState(progress), step: "name" },
      {
        role: "assistant",
        text: welcomeText(event.displayName),
        question: "name",
        anchor: event.anchor,
        chips: nameChips(),
      },
    );
    return { state: next, effects: [{ type: "persist_progress", progress }] };
  }

  if (event.type === "resume") {
    const question = firstPendingQuestion(event.progress);
    if (event.progress.status === "completed") {
      return { state: emptyState(event.progress), effects: [] };
    }
    if (!question) {
      const progress = complete(event.progress, event.today);
      return { state: emptyState(progress), effects: [{ type: "persist_progress", progress }] };
    }
    const next = askQuestion(
      emptyState(event.progress),
      question,
      resumeQuestionText(question),
      event.anchor,
    );
    return { state: next, effects: [] };
  }

  if (!state) return { state: emptyState(newChatOnboardingProgress()), effects: [] };

  if (event.type === "custom_name") {
    return NAME_ANSWER_STEPS.has(state.step)
      ? commitAgentName(state, event.name, event.anchor)
      : { state, effects: [] };
  }

  if (event.type === "save_result") {
    // Legacy compatibility: optimistic transitions already advanced the UI at 0ms.
    if (state.step !== "saving" && state.step !== "saving_name") return { state, effects: [] };
    if (!event.ok) {
      const next = pushTurn(
        { ...state, step: state.step === "saving_name" ? "name_save_failed" : "save_failed" },
        {
          role: "assistant",
          text: SAVE_FAILED_TEXT,
          anchor: event.anchor,
          chips: [
            { id: "retry_save", label: "Try again" },
            { id: "dont_save", label: "Not now" },
          ],
        },
      );
      return { state: next, effects: [] };
    }
    if (state.step === "saving_name") {
      const progress = mark(state.progress, "name", "answered");
      const next = askQuestion(
        { ...state, progress },
        "tone",
        toneQuestionText(state.draft.agentName, false),
        event.anchor,
      );
      return { state: next, effects: [{ type: "persist_progress", progress }] };
    }
    const progress = complete(state.progress, event.today);
    const next = pushTurn(
      { ...state, progress, step: "done", draft: { agentName: null, tone: null } },
      { role: "assistant", text: SAVED_TEXT, anchor: event.anchor },
    );
    return { state: next, effects: [{ type: "persist_progress", progress }] };
  }

  const { chipId, anchor, today } = event;
  const current = state.step;

  // Legacy migration: if an older in-memory step is at "focus" or "focus_action", move straight to "tone".
  if (current === "focus" || current === "focus_action") {
    if (firstPendingQuestion(state.progress) === "tone" || state.progress.questions.tone === "pending") {
      const next = askQuestion(state, "tone", toneQuestionText(), anchor);
      return { state: next, effects: [] };
    }
    const progress = complete(state.progress, today);
    const next = pushTurn({ ...state, progress, step: "done" }, { role: "assistant", text: DONE_TEXT, anchor });
    return { state: next, effects: [{ type: "persist_progress", progress }] };
  }

  // Legacy migration: if an older in-memory step was parked at "confirm", auto-complete cleanly.
  if (current === "confirm") {
    if (chipId === "save" && state.draft.tone) {
      return commitTone(state, state.draft.tone, anchor, today);
    }
    const progress = complete(state.progress, today);
    const next = pushTurn({ ...state, progress, step: "done" }, { role: "assistant", text: DONE_TEXT, anchor });
    return { state: next, effects: [{ type: "persist_progress", progress }] };
  }

  if (chipId === "skip") {
    const question: ChatOnboardingQuestionId | null =
      current === "name" || current === "name_typing"
        ? "name"
        : current === "tone"
          ? "tone"
          : null;
    if (!question) return { state, effects: [] };
    return skipQuestion(state, question, anchor, today);
  }

  if (current === "name" || current === "name_typing") {
    const suggestion = suggestedOneName(chipId);
    if (suggestion) return commitAgentName(state, suggestion, anchor);
    if (chipId === "name_other" && current === "name") {
      // Reveal inline custom-name mode on the active Beat 1 turn without spamming an extra assistant bubble.
      const last = state.turns.at(-1);
      const updatedTurns =
        last && last.role === "assistant" && last.question === "name"
          ? [...state.turns.slice(0, -1), { ...last, customName: true as const }]
          : state.turns;
      return {
        state: { ...state, step: "name_typing", turns: updatedTurns },
        effects: [],
      };
    }
    return { state, effects: [] };
  }

  if (current === "tone" && chipId.startsWith("tone_")) {
    const tone = chipId.slice("tone_".length) as ChatOnboardingTone;
    if (!(tone in CHAT_ONBOARDING_TONE_LABEL)) return { state, effects: [] };
    return commitTone(state, tone, anchor, today);
  }

  if (current === "name_save_failed" && chipId === "dont_save") {
    return skipQuestion({ ...state, draft: { agentName: null, tone: null } }, "name", anchor, today);
  }

  if (current === "save_failed" && chipId === "dont_save") {
    const progress = complete(state.progress, today);
    const next = pushTurn(
      { ...state, progress, step: "done", draft: { agentName: null, tone: null } },
      { role: "assistant", text: DONE_TEXT, anchor },
    );
    return { state: next, effects: [{ type: "persist_progress", progress }] };
  }

  return { state, effects: [] };
}

/** The one turn whose onboarding controls are actionable. */
export function activeControlTurnId(state: ChatOnboardingState | null): string | null {
  const last = state?.turns.at(-1);
  if (!last || last.role !== "assistant" || !last.chips?.length) return null;
  if (state?.step === "done" || state?.step === "saving" || state?.step === "saving_name") return null;
  return last.id;
}
