/**
 * Which chat turns may become lasting memory when they touch an outside action.
 *
 * A meeting, email, connection request or location share is talked about, drafted, called
 * off or done. Only a receipt from the action itself makes it done. Everything before that
 * stays in its own chat: saved memory once kept a drafted meeting and told the owner, in a
 * new chat, that it had been scheduled.
 *
 * The stage comes from the tools One used and the reviews it showed, never from its words.
 * The Private Pod applies the same rule in `hushh_mcp/one_adk/action_lifecycle.py`.
 */

import { forgetRequest } from "@/lib/pkm/forget-request";

const PREPARING_TOOL_RE =
  /^(?:propose_calendar_\w+|confirm_prepared_calendar_proposal|open_calendar_invitation|open_gmail_\w*(?:draft|reply)|propose_scheduled_gmail_send|propose_location_action|propose_app_action|propose_send_(?:circle_)?message|propose_(?:information|document)_request|propose_drive_(?:\w+_)?share)$/;

const NAMES_MEMORY_RE = /\b(?:memory|memories|yaad|wiki|notes?|profile|facts?|preferences?)\b/i;

/** "giri ko hata do" or "remove that". In an open draft these mean the draft, not memory. */
const removesFromDraft = (text: string) =>
  forgetRequest(text) === "maybe" && !NAMES_MEMORY_RE.test(text);

export const VERIFIED_RECEIPT_PREFIX = "[Verified receipt]";
export const UNFINISHED_REQUEST_PREFIX = "[Unfinished request]";

export type ActionTurnMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  status?: string;
  streamEvents?: ReadonlyArray<{ toolBadge?: string }>;
  specialistDirective?: unknown;
  locationChatProposal?: unknown;
  /** Set only by the code that ran a confirmed action and saw it succeed. */
  actionReceipt?: "completed";
};

export type MemoryTreatment = "keep" | "drop" | "unfinished_fact" | "receipt" | "wait";

export function preparesOutsideAction(message: ActionTurnMessage): boolean {
  return Boolean(
    message.specialistDirective ||
    message.locationChatProposal ||
    message.streamEvents?.some(event => event.toolBadge && PREPARING_TOOL_RE.test(event.toolBadge)),
  );
}

/**
 * How each message may be remembered.
 *
 * `statesLastingFact` says whether the owner's words hold something to keep whatever the
 * request was about, such as "remember ..." or "my manager is Dana". Those are kept from an
 * unfinished turn with a label, so only the fact is saved.
 */
export function memoryTreatments(
  messages: readonly ActionTurnMessage[],
  statesLastingFact: (text: string) => boolean,
): Map<string, MemoryTreatment> {
  const treatments = new Map<string, MemoryTreatment>();
  let unfinished = false;
  for (let start = 0; start < messages.length;) {
    let end = start + 1;
    while (end < messages.length && messages[end]!.role !== "user") end += 1;
    const turn = messages.slice(start, end);
    const receipt = turn.some(message => message.actionReceipt === "completed");
    const prepares = turn.some(preparesOutsideAction);
    const answering = turn.some(message => message.role === "assistant" && message.status === "streaming");
    for (const message of turn) {
      let treatment: MemoryTreatment = "keep";
      if (message.role === "assistant") {
        if (message.actionReceipt === "completed") treatment = "receipt";
        else if (prepares || unfinished) treatment = "drop";
      } else if ((unfinished || (prepares && !receipt)) && removesFromDraft(message.text)) {
        treatment = "drop";
      } else if (prepares && !receipt) {
        treatment = statesLastingFact(message.text) ? "unfinished_fact" : "drop";
      } else if (answering && !statesLastingFact(message.text)) {
        // What this turn does is not known until One has answered.
        treatment = "wait";
      }
      treatments.set(message.id, treatment);
    }
    if (receipt) unfinished = false;
    else if (prepares) unfinished = true;
    start = end;
  }
  return treatments;
}
