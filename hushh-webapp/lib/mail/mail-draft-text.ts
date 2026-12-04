import type { MailFollowup } from "@/lib/mail/mail-followup-model";

/** A gap a writer left for someone to fill in: "[date]", TBD, a run of underscores. */
const PLACEHOLDER = /\[[^\]\n]{1,60}\]|\b(?:TBD|TBC|XXX+)\b|_{3,}/;

export const hasPlaceholder = (text: string): boolean => PLACEHOLDER.test(text);

const NAME_WORD = String.raw`\p{Lu}[\p{L}.'’-]*`;
/** "Hi," "Hello team," "Dear Mr. Khan," "Good morning," at the very start. */
const GREETING = new RegExp(
  String.raw`^((?:Hi|Hello|Hey|Dear|Good (?:morning|afternoon|evening))(?: (?:there|all|team|everyone))?(?: ${NAME_WORD}(?: ${NAME_WORD})?)?),\s+(?=\S)`,
  "u",
);
/** A sign-off phrase that ends the text, optionally followed by a comma and a name: "Best,", "Regards, Sam Cole". */
const CLOSING = new RegExp(
  String.raw`([.!?])\s+(Best regards|Best wishes|Kind regards|Warm regards|With thanks|Thanks and regards|Many thanks|Thank you|Regards|Sincerely|Cheers|Thanks|Best)(?:(,)(?:\s+(${NAME_WORD}(?: ${NAME_WORD}){0,2}))?)?\s*$`,
  "u",
);

/**
 * A reply that was saved as one unbroken line (the writer used before layout was enforced) is laid out
 * the way a letter is: greeting, body, sign-off, each its own paragraph. Only the spaces between those
 * parts become line breaks, so every word stays as it was. Text that already has a line break, or has
 * no greeting or sign-off to separate, is returned untouched.
 */
export function layoutFlatReply(body: string): string {
  const text = body.trim();
  if (!text || /[\r\n]/.test(text)) return body;
  let rest = text;
  let greeting = "";
  let closing = "";
  const opening = GREETING.exec(rest);
  if (opening) {
    greeting = `${opening[1]},`;
    rest = rest.slice(opening[0].length);
  }
  const ending = CLOSING.exec(rest);
  if (ending) {
    closing = `${ending[2]}${ending[3] ?? ""}${ending[4] ? `\n${ending[4]}` : ""}`;
    rest = rest.slice(0, ending.index + 1);
  }
  rest = rest.trim();
  if ((!greeting && !closing) || !rest) return body;
  return [greeting, rest, closing].filter(Boolean).join("\n\n");
}

/**
 * A draft saved before drafts were checked and dated that still has a gap in it was machine text, never
 * the owner's own words, so it is not shown as a ready draft and a fresh one is written instead. Machine
 * text of that age that is one unbroken line is laid out in paragraphs, so what the owner reads is exactly
 * what is sent. Any other saved draft, edited or not, is kept exactly as the owner left it.
 */
export function usableSavedDraft(draft: MailFollowup["draft"]): MailFollowup["draft"] {
  if (!draft) return undefined;
  if (draft.draftedAt) return draft;
  if (hasPlaceholder(draft.body)) return undefined;
  const body = layoutFlatReply(draft.body);
  return body === draft.body ? draft : { ...draft, body };
}
