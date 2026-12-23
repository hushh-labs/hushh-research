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

/** What kind of action a draft or a receipt is about. A receipt closes drafts of its own kind only. */
export type ActionArea = string;

const PREPARING_TOOLS: ReadonlyArray<readonly [RegExp, ActionArea]> = [
  [/^(?:propose_calendar_\w+|confirm_prepared_calendar_proposal|open_calendar_invitation)$/, "calendar"],
  [/^(?:open_gmail_\w*(?:draft|reply)|propose_scheduled_gmail_send)$/, "email"],
  [/^propose_location_action$/, "location"],
  [/^propose_app_action$/, "app"],
  [/^propose_send_(?:circle_)?message$/, "message"],
  [/^propose_(?:information|document)_request$/, "request"],
  [/^propose_drive_(?:\w+_)?share$/, "drive"],
];

const NAMES_MEMORY_RE = /\b(?:memory|memories|yaad|wiki|notes?|profile|facts?|preferences?)\b/i;

/** "giri ko hata do" or "remove that". In an open draft these mean the draft, not memory. */
export const removesFromDraft = (text: string) =>
  forgetRequest(text) === "maybe" && !NAMES_MEMORY_RE.test(text);

export const VERIFIED_RECEIPT_PREFIX = "[Verified receipt]";
export const UNFINISHED_REQUEST_PREFIX = "[Unfinished request]";

export type ActionTurnMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  status?: string;
  streamEvents?: ReadonlyArray<{ toolBadge?: string }>;
  specialistDirective?: { delegateAgentId?: string } | null;
  locationChatProposal?: unknown;
  /** Set only by the code that ran a confirmed action and saw it succeed. */
  actionReceipt?: "completed";
  /** What that action was. Without it a receipt closes no draft. */
  actionArea?: ActionArea;
};

export type MemoryTreatment = "keep" | "drop" | "unfinished_fact" | "receipt" | "wait";

/** The kind of action a specialist's review card carries out. */
export function directiveArea(delegateAgentId: string | undefined): ActionArea {
  return (delegateAgentId ?? "specialist").replace(/^agent_/, "");
}

/** Every kind of outside action this message drafted. */
export function preparedAreas(message: ActionTurnMessage): Set<ActionArea> {
  const areas = new Set<ActionArea>();
  if (message.specialistDirective) areas.add(directiveArea(message.specialistDirective.delegateAgentId));
  if (message.locationChatProposal) areas.add("location");
  for (const { toolBadge } of message.streamEvents ?? []) {
    const area = toolBadge && PREPARING_TOOLS.find(([tool]) => tool.test(toolBadge))?.[1];
    if (area) areas.add(area);
  }
  return areas;
}

// Capitalised words that are nobody's name and no plan's title.
const NOT_NAMES = new Set((
  "the and you your yours for with what which who when where how why can could would should " +
  "that this these they their there here has have had will not yes sure okay done ready add added " +
  "send sent book booked make set move change changed schedule scheduled meet meeting email mail " +
  "invite share ask tell also please let want need got just still today tomorrow tonight morning " +
  "afternoon evening noon calendar google gmail hussh one app tap draft review card all are was " +
  "monday tuesday wednesday thursday friday saturday sunday january february march april may june " +
  "july august september october november december"
).split(" "));

const words = (text: string) => text.match(/\p{L}+/gu) ?? [];

/**
 * The capitalised words here, which is how a person or a plan is written. Any sentence opens
 * with a capital, so its first word counts only when the owner used it too.
 */
function names(text: string, openers: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();
  for (const sentence of text.replace(/[*_"“”()[\]#>]+/g, " ").split(/[.!?:;\n]+/)) {
    words(sentence).forEach((word, index) => {
      const name = word.toLowerCase();
      if (word.length < 3 || !/^\p{Lu}/u.test(word) || NOT_NAMES.has(name)) return;
      if (index || openers.has(name)) found.add(name);
    });
  }
  return found;
}

// Read only from One's own words while a draft is open. It never judges what the owner said.
const SAYS_DONE_RE =
  /\b(?:(?:re)?scheduled|(?:re)?booked|sent|e-?mailed|invited|shared|confirmed|cancell?ed|completed|set (?:up )?for|all set|(?:on|to) (?:the|your|their) calendar|bhej di?y?[ae]|ho gay[ai]|kar di?y?[ae])\b/i;

/**
 * How each message may be remembered.
 *
 * `statesLastingFact` says whether the owner's words hold something to keep whatever the
 * request was about, such as "remember ..." or "my manager is Dana". Those facts are kept
 * from an unfinished turn with a label, without the request around them. A later reply from
 * One is dropped only when it names who or what an open draft is about, or says something was
 * done. A draft read back from history counts the same way, so it can never silence a chat.
 */
export function memoryTreatments(
  messages: readonly ActionTurnMessage[],
  owner: { statesLastingFact: (text: string) => boolean; asksForSomething: (text: string) => boolean },
): Map<string, MemoryTreatment> {
  const treatments = new Map<string, MemoryTreatment>();
  const open = new Map<ActionArea, Set<string>>();
  for (let start = 0; start < messages.length;) {
    let end = start + 1;
    while (end < messages.length && messages[end]!.role !== "user") end += 1;
    const turn = messages.slice(start, end);
    const areas = new Set(turn.flatMap(message => [...preparedAreas(message)]));
    const done = new Set(turn.flatMap(message =>
      message.actionReceipt === "completed" && message.actionArea ? [message.actionArea] : []));
    const unfinished = [...areas].filter(area => !done.has(area));
    const answering = turn.some(message => message.role === "assistant" && message.status === "streaming");
    if (unfinished.length) {
      const said = new Set(turn.flatMap(message => message.role === "user" ? words(message.text.toLowerCase()) : []));
      const about = turn.flatMap(message => [...names(message.text, said)]);
      for (const area of unfinished) open.set(area, new Set([...(open.get(area) ?? []), ...about]));
    }
    for (const area of done) open.delete(area);
    const drafted = new Set([...open.values()].flatMap(held => [...held]));
    for (const message of turn) {
      let treatment: MemoryTreatment = "keep";
      if (message.role === "assistant") {
        if (message.actionReceipt === "completed") treatment = "receipt";
        else if (unfinished.length || (open.size > 0 && (SAYS_DONE_RE.test(message.text) ||
          [...names(message.text, drafted)].some(name => drafted.has(name))))) treatment = "drop";
      } else if (unfinished.length) {
        treatment = owner.statesLastingFact(message.text) ? "unfinished_fact" : "drop";
      } else if (open.size > 0 && removesFromDraft(message.text)) {
        treatment = "drop";
      } else if (answering && (!owner.statesLastingFact(message.text) || owner.asksForSomething(message.text))) {
        // What this turn does is not known until One has answered.
        treatment = "wait";
      }
      treatments.set(message.id, treatment);
    }
    start = end;
  }
  return treatments;
}
