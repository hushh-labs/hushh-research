/** Fixed public copy for server-authored terminal chat codes. */
export const MODEL_CAPACITY_MESSAGE = "One is temporarily at capacity. Please try again in a moment.";
export const ONE_HIGH_DEMAND_MESSAGE =
  "One is experiencing high demand right now. Try again shortly, or connect your own AI key to continue uninterrupted.";
export const ONE_ALLOWANCE_EXHAUSTED_MESSAGE =
  "You have used this month's included One allowance. Connect your own AI key to keep going right away, or wait for your monthly reset.";

const MESSAGES: Record<string, string> = {
  // No chat was created. The person keeps the most chats One holds; say how to go on.
  CHAT_LIMIT_REACHED:
    "You have 1,000 chats, the most One can keep. Open an older chat to continue it, or delete one to start a new chat.",
  AGENT_RUNTIME_LLM_CALL_LIMIT:
    "One reached the step limit for this request. Check completed steps before continuing with a smaller request.",
  RESOURCE_EXHAUSTED: MODEL_CAPACITY_MESSAGE,
  ONE_HIGH_DEMAND: ONE_HIGH_DEMAND_MESSAGE,
  ONE_ALLOWANCE_EXHAUSTED: ONE_ALLOWANCE_EXHAUSTED_MESSAGE,
  MODEL_UNAVAILABLE: "One's model service was briefly unavailable. Please try again.",
  SERVER_RESTARTING: "One was interrupted because the service restarted. Please send that again.",
  TEXT_AUTHORITY_ENDED: "Chat access changed. Please check your access before trying again.",
  TEXT_CONTENT_FILTERED: "This response was filtered. Try rephrasing your message.",
  // The step may already have taken effect, so this never invites a blind resend.
  AGENT_RUNTIME_UNFINISHED_WORK:
    "One started a step that didn't finish. Check whether it went through before you try again.",
};

export function managedChatRunErrorMessage(code?: string): string | undefined {
  return code && Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : undefined;
}

/** A turn refused before it started. Nothing was sent to a model, so sending it again is safe. */
const REFUSED: Record<string, string> = {
  CHAT_RATE_LIMITED: "Too many messages at once. Try again in a minute.",
  CHAT_UNAVAILABLE: "One isn't responding. Try again in a moment.",
  ONE_HIGH_DEMAND: ONE_HIGH_DEMAND_MESSAGE,
  ONE_ALLOWANCE_EXHAUSTED: ONE_ALLOWANCE_EXHAUSTED_MESSAGE,
};

/** The refusal may arrive as a code, or inside the text of a failed request. */
export function refusedTurnMessage(message: string, code?: string): string | undefined {
  const found = Object.keys(REFUSED).find((known) => known === code || message.includes(known));
  return found && REFUSED[found];
}
