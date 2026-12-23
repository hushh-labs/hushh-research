/**
 * Reads a short typed message as a plain yes or no to a waiting card. This is the only
 * place that decides what counts as one; Location and the composer router both use it.
 *
 * A connector write is approved only by the review card's own button, and so is every
 * other tap-only card (see typed-confirmation.ts). This file only says what was typed.
 *
 * The whole message has to be a yes. "ok make it 6" and "yes but skip Ankit" change
 * something, so they are for One to read and never approve what is on screen.
 */

// Anything longer is a real instruction ("yes but only five"), not a bare reply.
const MAX_REPLY_LENGTH = 40;

/** Longest first, so "go for it" is read before "go". English, Tanglish and Hinglish. */
const YES_PHRASES = [
  "yes", "y", "yep", "yeah", "yup", "ya", "ok", "okay", "k", "sure", "approve", "approved",
  "approve all", "approve it", "go ahead", "confirm", "confirmed", "confirm it", "do it", "do that",
  "proceed", "please do", "sounds good", "go for it", "allow", "book it", "schedule it",
  "send", "send it", "send them", "send all", "send now", "send the request", "send the requests",
  "ama", "aama", "aamaa", "pannu", "pannunga", "pannidu", "anuppu", "anuppunga", "seri",
  "haan", "haa", "ha", "haan ji", "kar do", "kardo", "bhej do", "bhejdo", "thik hai", "theek hai",
] as const;

const NO_PHRASES = [
  "no", "n", "nope", "nah", "cancel", "decline", "deny", "stop", "skip", "dont", "do not",
  "no thanks", "no thank you", "never mind", "nevermind",
  "venda", "vendam", "venam", "vena", "nahi", "nahin", "mat bhejo", "mat karo", "chhodo", "chodo",
] as const;

/** Said around a yes without changing what it approves. */
const COURTESIES = ["please", "pls", "now", "and"] as const;

const byLength = (phrases: readonly string[]) =>
  phrases.map((phrase) => phrase.split(" ")).sort((left, right) => right.length - left.length);
const YES = byLength(YES_PHRASES);
const NO = byLength(NO_PHRASES);
const COURTESY = new Set<string>(COURTESIES);

// Punctuation, whitespace and emoji only separate words.
const SEPARATORS = /[^\p{L}\p{N}]+/gu;
const YES_EMOJI = /^[\s\p{P}]*(?:[\u{1F44D}\u{1F44C}\u2705]\uFE0F?\p{Emoji_Modifier}?[\s\p{P}]*)+$/u;
const NO_EMOJI = /^[\s\p{P}]*(?:[\u{1F44E}\u274C]\uFE0F?\p{Emoji_Modifier}?[\s\p{P}]*)+$/u;

export type TypedReply =
  /** `count` is the number in "send all 3". It must match what is on the card. */
  | { kind: "yes"; count?: number }
  | { kind: "no" };

/** Consumes every word as one of these phrases, or gives up. */
function readsAs(words: readonly string[], phrases: readonly string[][]): { count?: number } | null {
  let found = false;
  let count: number | undefined;
  for (let index = 0; index < words.length;) {
    const phrase = phrases.find((candidate) => candidate.every((word, offset) => words[index + offset] === word));
    if (phrase) {
      found = true;
      index += phrase.length;
      // "send all 3" and "approve all 3": the label on a card for several people.
      if (phrase.at(-1) === "all" && /^\d{1,2}$/.test(words[index] ?? "")) {
        count = Number(words[index]);
        index += 1;
      }
    } else if (COURTESY.has(words[index]!)) {
      index += 1;
    } else {
      return null;
    }
  }
  return found ? (count === undefined ? {} : { count }) : null;
}

/** A plain yes, a plain no, or null when the message says anything else. */
export function readTypedReply(text: string): TypedReply | null {
  if (text.length > MAX_REPLY_LENGTH) return null;
  const folded = text.normalize("NFKC").toLowerCase();
  if (YES_EMOJI.test(folded)) return { kind: "yes" };
  if (NO_EMOJI.test(folded)) return { kind: "no" };
  const words = folded.replace(/['\u2019]/g, "").replace(SEPARATORS, " ").trim().split(" ").filter(Boolean);
  // "ha" is a yes. "ha ha" is a laugh.
  if (!words.length || (words.length > 1 && words.every((word) => word === "ha"))) return null;
  const no = readsAs(words, NO);
  if (no) return { kind: "no" };
  const yes = readsAs(words, YES);
  return yes ? { kind: "yes", ...yes } : null;
}

/** A yes that may approve something. A question ("send it?") asks; it does not answer. */
export function isBareAffirmativeReviewReply(text: string): boolean {
  return readTypedReply(text)?.kind === "yes" && !text.includes("?");
}

export function isBareNegativeReviewReply(text: string): boolean {
  return readTypedReply(text)?.kind === "no";
}

/** True for a short message that is only an affirmative or negative reply. */
export function isBareReviewReply(text: string): boolean {
  return readTypedReply(text) !== null;
}
