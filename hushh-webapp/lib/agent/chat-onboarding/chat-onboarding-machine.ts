/**
 * Pure state machine for One's conversational onboarding.
 *
 * No React, no I/O: `reduceChatOnboarding` takes an event and returns the next
 * state plus the side effects the host must run. That keeps the ordering
 * guarantees (one question per turn, save only on confirm, and a name typed
 * while the name question is pending answers that question) provable in unit
 * tests. Only the name question reads free text; focus and tone are chips.
 */
import {
  CHAT_ONBOARDING_FOCUS_PLAN,
  CHAT_ONBOARDING_QUESTIONS,
  CHAT_ONBOARDING_SKIP_LABEL,
  CHAT_ONBOARDING_TONE_LABEL,
  DONE_TEXT,
  NOT_SAVED_TEXT,
  SAVED_TEXT,
  SAVE_FAILED_TEXT,
  confirmChips,
  confirmText,
  focusChips,
  focusLabel,
  focusQuestionText,
  nameChips,
  suggestedOneName,
  resumeQuestionText,
  toneChips,
  toneQuestionText,
  welcomeText,
  type ChatOnboardingChip,
  type ChatOnboardingChipId,
  type ChatOnboardingConnectAction,
  type ChatOnboardingFocus,
  type ChatOnboardingQuestionId,
  type ChatOnboardingQuestionStatus,
  type ChatOnboardingTone,
} from "@/lib/agent/chat-onboarding/chat-onboarding-script";

/**
 * The only state that outlives the tab. It carries no answer values: which
 * questions were answered or skipped, and two calendar dates. Names and tone
 * live in encrypted memory, and only after the person confirms.
 */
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
  /**
   * The id of the last real chat message when this turn was created, so an
   * unrelated exchange interleaves in order. `null` means "before any message".
   */
  anchor: string | null;
  /** Rendered only while this is the active assistant turn. */
  chips?: ChatOnboardingChip[];
  /** Authored question identity, independent of explanatory chat turns. */
  question?: ChatOnboardingQuestionId;
  /** At most one inline connect action (the "help with first" reply). */
  action?: ChatOnboardingConnectAction;
  customName?: true;
};

export type ChatOnboardingState = {
  progress: ChatOnboardingProgress;
  step: ChatOnboardingStep;
  /** Session-only drafts. Never persisted, never sent to the server in plaintext. */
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
    questions: { name: "pending", focus: "pending", tone: "pending" },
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
  const chips =
    question === "name" ? nameChips() : question === "focus" ? focusChips() : toneChips();
  return pushTurn({ ...state, step: question }, { role: "assistant", text, anchor, chips, question });
}

/** After the tone question: confirm only when something is worth saving. */
function finishQuestions(
  state: ChatOnboardingState,
  anchor: string | null,
  today: string,
): ChatOnboardingResult {
  const { tone } = state.draft;
  if (tone) {
    // Progress is persisted only when the flow ends (save, decline or failure
    // acknowledged), so a reload before confirming re-asks nothing but also
    // saves nothing.
    const next = pushTurn(
      { ...state, step: "confirm" },
      { role: "assistant", text: confirmText(tone), anchor, chips: confirmChips() },
    );
    return { state: next, effects: [{ type: "persist_progress", progress: next.progress }] };
  }
  const progress = complete(state.progress, today);
  const next = pushTurn({ ...state, progress, step: "done" }, { role: "assistant", text: DONE_TEXT, anchor });
  return { state: next, effects: [{ type: "persist_progress", progress }] };
}

function answerQuestion(
  state: ChatOnboardingState,
  question: ChatOnboardingQuestionId,
  status: "answered" | "skipped",
  userText: string,
  anchor: string | null,
  today: string,
): ChatOnboardingResult {
  const progress = mark(state.progress, question, status);
  let next = pushTurn({ ...state, progress }, { role: "user", text: userText, anchor });
  if (question === "name") {
    next = askQuestion(
      next,
      "focus",
      focusQuestionText(next.draft.agentName, status === "skipped"),
      anchor,
    );
    return { state: next, effects: [{ type: "persist_progress", progress }] };
  }
  if (question === "focus") {
    next = askQuestion(next, "tone", toneQuestionText(), anchor);
    return { state: next, effects: [{ type: "persist_progress", progress }] };
  }
  return finishQuestions(next, anchor, today);
}

function saveAgentName(
  state: ChatOnboardingState,
  name: string,
  anchor: string | null,
): ChatOnboardingResult {
  const selected = pushTurn(
    { ...state, step: "saving_name", draft: { ...state.draft, agentName: name } },
    { role: "user", text: name, anchor },
  );
  return {
    state: pushTurn(selected, { role: "assistant", text: "Saving my name…", anchor }),
    effects: [{ type: "save_agent_name", name }],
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
      // Every question was answered or skipped but the tab closed before the
      // person confirmed. The unconfirmed answers were session-only and are
      // gone, so nothing is saved; close the flow so it never repeats.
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
    // The same answer whether it came from the name field, from "Choose another
    // name", or from the main composer while the name question is pending. A
    // failed save keeps the question open, so a retyped name is accepted too.
    return NAME_ANSWER_STEPS.has(state.step)
      ? saveAgentName(state, event.name, event.anchor)
      : { state, effects: [] };
  }

  if (event.type === "save_result") {
    if (state.step !== "saving" && state.step !== "saving_name") return { state, effects: [] };
    // Replace the temporary saving turn with the outcome, rather than leaving
    // a stale progress message in the transcript.
    if (state.step === "saving_name") state = { ...state, turns: state.turns.slice(0, -1) };
    if (!event.ok) {
      const next = pushTurn(
        { ...state, step: state.step === "saving_name" ? "name_save_failed" : "save_failed" },
        {
          role: "assistant",
          text: state.step === "saving_name"
            ? "I couldn't save my name. Try again, or continue without changing it."
            : SAVE_FAILED_TEXT,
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
        { ...state, progress, draft: { agentName: null, tone: null } },
        "focus", focusQuestionText(state.draft.agentName, false), event.anchor,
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

  // Chip events.
  const { chipId, anchor, today } = event;
  const current = state.step;

  if (chipId === "skip") {
    const question: ChatOnboardingQuestionId | null =
      current === "name" || current === "name_typing"
        ? "name"
        : current === "focus"
          ? "focus"
          : current === "tone"
            ? "tone"
            : null;
    if (!question) return { state, effects: [] };
    return answerQuestion(state, question, "skipped", CHAT_ONBOARDING_SKIP_LABEL, anchor, today);
  }

  if (current === "name" || current === "name_typing") {
    const suggestion = suggestedOneName(chipId);
    if (suggestion && current === "name") return saveAgentName(state, suggestion, anchor);
    if (chipId === "name_other" && current === "name") {
      const next = pushTurn(
        { ...state, step: "name_typing" },
        { role: "assistant", text: "Enter a name for me.", anchor, question: "name",
          customName: true, chips: [{ id: "skip", label: CHAT_ONBOARDING_SKIP_LABEL }] },
      );
      return { state: next, effects: [] };
    }
    return { state, effects: [] };
  }

  if (current === "focus" && chipId.startsWith("focus_")) {
    const focus = chipId.slice("focus_".length) as ChatOnboardingFocus | "chat";
    const plan = CHAT_ONBOARDING_FOCUS_PLAN[focus];
    if (!plan) return { state, effects: [] };
    const selected = pushTurn(state, { role: "user", text: focusLabel(focus), anchor });
    if (plan.action) {
      const next = pushTurn({ ...selected, step: "focus_action" }, {
        role: "assistant",
        text: plan.explanation,
        anchor,
        action: plan.action,
        chips: [{ id: "continue_after_focus", label: "Continue in chat" }],
      });
      return { state: next, effects: [] };
    }
    const progress = mark(state.progress, "focus", "answered");
    const explained = pushTurn({ ...selected, progress }, {
      role: "assistant", text: plan.explanation, anchor,
    });
    const next = askQuestion(explained, "tone", toneQuestionText(), anchor);
    return { state: next, effects: [{ type: "persist_progress", progress }] };
  }

  if (current === "focus_action" && chipId === "continue_after_focus") {
    const progress = mark(state.progress, "focus", "answered");
    const next = askQuestion({ ...state, progress }, "tone", toneQuestionText(), anchor);
    return { state: next, effects: [{ type: "persist_progress", progress }] };
  }

  if (current === "tone" && chipId.startsWith("tone_")) {
    const tone = chipId.slice("tone_".length) as ChatOnboardingTone;
    if (!(tone in CHAT_ONBOARDING_TONE_LABEL)) return { state, effects: [] };
    return answerQuestion(
      { ...state, draft: { ...state.draft, tone } },
      "tone",
      "answered",
      CHAT_ONBOARDING_TONE_LABEL[tone],
      anchor,
      today,
    );
  }

  if (current === "name_save_failed" && chipId === "dont_save") {
    return answerQuestion({ ...state, draft: { agentName: null, tone: null } }, "name", "skipped", "Not now", anchor, today);
  }
  if ((current === "confirm" && chipId === "save") || ((current === "save_failed" || current === "name_save_failed") && chipId === "retry_save")) {
    let next = pushTurn(
      { ...state, step: current === "name_save_failed" ? "saving_name" : "saving" },
      { role: "user", text: chipId === "save" ? "Save to memory" : "Try again", anchor },
    );
    if (current === "name_save_failed" && state.draft.agentName) {
      next = pushTurn(next, { role: "assistant", text: "Saving my name…", anchor });
      return { state: next, effects: [{ type: "save_agent_name", name: state.draft.agentName }] };
    }
    return { state: next, effects: state.draft.tone ? [{ type: "save_tone", tone: state.draft.tone }] : [] };
  }

  if ((current === "confirm" || current === "save_failed") && chipId === "dont_save") {
    const progress = complete(state.progress, today);
    let next = pushTurn(
      { ...state, progress, step: "done", draft: { agentName: null, tone: null } },
      { role: "user", text: current === "confirm" ? "Don't save" : "Not now", anchor },
    );
    next = pushTurn(next, { role: "assistant", text: NOT_SAVED_TEXT, anchor });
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
