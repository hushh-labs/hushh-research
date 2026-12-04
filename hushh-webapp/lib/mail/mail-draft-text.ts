import type { MailFollowup } from "@/lib/mail/mail-followup-model";

/** A gap a writer left for someone to fill in: "[date]", TBD, a run of underscores. */
const PLACEHOLDER = /\[[^\]\n]{1,60}\]|\b(?:TBD|TBC|XXX+)\b|_{3,}/;

export const hasPlaceholder = (text: string): boolean => PLACEHOLDER.test(text);

/**
 * A draft saved before drafts were checked and dated that still has a gap in it was machine text, never
 * the owner's own words, so it is not shown as a ready draft and a fresh one is written instead. Any
 * other saved draft, edited or not, is kept exactly as the owner left it.
 */
export function usableSavedDraft(draft: MailFollowup["draft"]): MailFollowup["draft"] {
  if (!draft) return undefined;
  return !draft.draftedAt && hasPlaceholder(draft.body) ? undefined : draft;
}
