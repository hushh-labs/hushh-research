/**
 * Recognises a bare yes or no, so Chat can point at a card that needs a tap, without wiping it.
 *
 * This list never approves anything in the smart-approval tier. Those cards are answered in the
 * owner's own words, which One reads (see waiting-card.ts), so do not add phrases here. It still
 * confirms the owner's own solo Calendar events and other cards that need no approval of anyone.
 */

// Anything longer is a real instruction ("yes but only five"), not a bare reply.
const MAX_REPLY_LENGTH = 40;

const BARE_AFFIRMATIVE_REPLIES = new Set([
  "yes", "y", "yep", "yeah", "yup", "ya", "ok", "okay", "k", "sure", "approve",
  "approved", "go ahead", "confirm", "confirmed", "do it", "proceed", "please do",
  "yes please", "sounds good", "go for it", "allow", "book it", "schedule it",
]);

const BARE_NEGATIVE_REPLIES = new Set([
  "no", "n", "nope", "nah", "cancel", "decline", "deny", "stop", "dont", "do not",
  "no thanks", "never mind", "nevermind",
]);

// Punctuation, whitespace and emoji only separate words.
const SEPARATORS = /[^\p{L}\p{N}]+/gu;
const AFFIRMATIVE_EMOJI_REPLY =
  /^[\s\p{P}]*(?:[\u{1F44D}\u{1F44C}\u2705]\uFE0F?\p{Emoji_Modifier}?[\s\p{P}]*)+$/u;
const NEGATIVE_EMOJI_REPLY =
  /^[\s\p{P}]*(?:[\u{1F44E}\u274C]\uFE0F?\p{Emoji_Modifier}?[\s\p{P}]*)+$/u;
const EMOJI_REPLY =
  /^[\s\p{P}]*(?:[\u{1F44D}\u{1F44E}\u{1F44C}\u2705\u274C]\uFE0F?\p{Emoji_Modifier}?[\s\p{P}]*)+$/u;

function normalizeBareReply(text: string): { folded: string; normalized: string } {
  const folded = text.normalize("NFKC").toLowerCase();
  const normalized = folded
    .replace(/['\u2019]/g, "")
    .replace(SEPARATORS, " ")
    .trim();
  return { folded, normalized };
}

export function isBareAffirmativeReviewReply(text: string): boolean {
  if (text.length > MAX_REPLY_LENGTH) return false;
  const { folded, normalized } = normalizeBareReply(text);
  if (AFFIRMATIVE_EMOJI_REPLY.test(folded)) return true;
  return BARE_AFFIRMATIVE_REPLIES.has(normalized);
}

export function isBareNegativeReviewReply(text: string): boolean {
  if (text.length > MAX_REPLY_LENGTH) return false;
  const { folded, normalized } = normalizeBareReply(text);
  if (NEGATIVE_EMOJI_REPLY.test(folded)) return true;
  return BARE_NEGATIVE_REPLIES.has(normalized);
}

/** True for a short message that is only an affirmative or negative reply. */
export function isBareReviewReply(text: string): boolean {
  if (text.length > MAX_REPLY_LENGTH) return false;
  const { folded, normalized } = normalizeBareReply(text);
  if (EMOJI_REPLY.test(folded)) return true;
  return (
    BARE_AFFIRMATIVE_REPLIES.has(normalized) ||
    BARE_NEGATIVE_REPLIES.has(normalized)
  );
}
