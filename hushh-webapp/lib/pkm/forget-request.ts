/**
 * Reads whether a message asks One to forget something. It will never be complete:
 * a request it misses is still saved a little later. A match starts a paid rewrite
 * at once, so what only sounds like a request ("Delete that draft") is left out.
 */
const MEMORY = "(?:memory|memories|wiki|what you (?:know|saved|remember))";
const REMOVE = "(?:delete|remove|erase|clear|purge|wipe|get rid of)";
const NEAR = "[^.,!?;]{0,60}?";
/** "I always forget my keys", "Don't forget" and "Don't let me forget" ask for nothing to be removed. */
const NOT_ASKED =
  "(?<!(?:\\bdid you|\\b(?:i|we|they|he|she|me)(?:['’]\\w+)?(?: \\w+)?|n['’]t(?: you)?|\\b(?:not|never|dont|cannot)(?: ever| you| to)?) )";
/** The rest of the sentence is about another thing or place: "my last payment", "from the guest list". */
const ELSEWHERE =
  "(?![^.,!?;]{0,120}\\b(?:(?<!['’]s )(?:drafts?|e-?mails?|messages?|files?|documents?|photos?|pictures?|meetings?|events?|calendar|schedule|reminders?|alarms?|tasks?|calls?|chats?|invites?|links?|cards?|accounts?|payments?|orders?|cart|doubts?)\\b(?! address)|(?:from|in|on|off|to|with) (?:the|this|that)\\b))";
const STOP =
  "(?:stop|quit|never(?: ever)?|(?:don['’]?t|do not)(?: (?:need|have) to)?|no (?:longer )?need to)";
const REMEMBERING =
  "(?:(?:remember|memori[sz]|mention|keep|stor|sav)(?:e|ing)?|bring(?:ing)? up)";
const OF_MINE = "(?:my|(?:where|when|what|who|how|that) (?:i|my))\\b";

const CLEAR = new RegExp(`\\b(?:${[
  `${NOT_ASKED}forget(?! (?:to|it)\\b)`,
  "bhool\\s+ja(?:o|na)?",
  `(?:hata|mita)\\s+do\\b${NEAR}\\bmemory`,
  `${REMOVE} ${NEAR}(?:\\b${MEMORY}|\\beverything(?: you know|(?: about me)?[.!?]*$))`,
  // Not "Delete the email that I sent".
  `${REMOVE} (?:(?:the )?(?:facts?|notes?|part) )?that i\\b`,
  `(?:drop|take) ${NEAR}(?:from|out of) (?:my |your )?${MEMORY}`,
  `(?:${NOT_ASKED}${STOP}|don['’]?t want you to) ${REMEMBERING} ${OF_MINE}${ELSEWHERE}`,
].join("|")})(?!\\w)`, "i");
const MAYBE = new RegExp(
  `\\b(?:${REMOVE} (?:that|this|it|my|(?:[\\w'’-]+ ){0,4}(?:facts?|notes?|preferences?|details?|profile|records?|entry|entries))\\b${ELSEWHERE}|(?:hata|mita)\\s+do\\b)`, "i");

/** "maybe" could be about something other than memory, so it is acted on but never answered with "nothing was removed". */
export function forgetRequest(text: string): "clear" | "maybe" | null {
  return CLEAR.test(text) ? "clear" : MAYBE.test(text) ? "maybe" : null;
}
