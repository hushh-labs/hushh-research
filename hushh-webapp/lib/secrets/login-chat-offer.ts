import { planSecretCaptures } from "@/lib/pkm/secret-span-guard";

/**
 * A password typed into chat never reaches One. The composer's secret guard
 * already finds it; this turns that finding into the secure save card instead
 * of an omitted placeholder: the site and username are read from the rest of the
 * message, and the password is handed to the card once, in memory only.
 */

/** Only typed passwords become a login card; API keys and tokens keep the existing guard. */
const PASSWORD_PATTERNS: ReadonlySet<string> = new Set(["password_assignment", "password_phrase"]);
const SITE_STOPWORDS = new Set([
  "a", "an", "the", "my", "your", "our", "this", "that", "its", "it", "new", "old", "save", "store", "keep", "remember",
  "password", "passwd", "pwd", "login", "account", "is", "was", "for", "on", "to", "at", "in", "me", "please", "and", "with",
  "username", "user", "email", "id", "i", "want", "need",
]);
const PROMPT_LABEL = "Password kept off chat";

export type LoginChatOffer = {
  /** What the transcript shows: the message with the password replaced by a protected chip. */
  shownText: string;
  website: string;
  username: string;
  password: string;
};

function siteFrom(text: string): string {
  const withoutEmails = text.replace(/[^\s@]+@[^\s@]+\.[a-z]{2,}/gi, " ");
  const domain = withoutEmails.match(/\b((?:[a-z0-9-]+\.)+[a-z]{2,})\b/i)?.[1];
  if (domain) return domain.toLowerCase();
  const candidates = [
    /\b(?:for|on|to|at|into)\s+(?:my\s+)?([a-z0-9][a-z0-9.-]{1,40})\b/i,
    /\b([a-z0-9][a-z0-9.-]{1,40})\s+(?:password|passwd|pwd|login|account)\b/i,
  ];
  for (const pattern of candidates) {
    const word = withoutEmails.match(pattern)?.[1]?.toLowerCase();
    if (word && !SITE_STOPWORDS.has(word)) return word;
  }
  return "";
}

function usernameFrom(text: string): string {
  const email = text.match(/[^\s@"',;:]+@[^\s@"',;]+\.[a-z]{2,}/i)?.[0];
  if (email) return email;
  const named = text.match(/\b(?:user\s?name|user|login|id)\s*(?:is|:|=)\s*["']?([^\s"',;]+)/i)?.[1];
  return named && !SITE_STOPWORDS.has(named.toLowerCase()) ? named : "";
}

/**
 * The login card offer for a typed message, or null when it holds no typed
 * password, more than one, or other secrets too: those keep the existing guard,
 * which omits every secret, so none is dropped silently.
 */
export function loginOfferFromTypedText(text: string): LoginChatOffer | null {
  const plan = planSecretCaptures([text]);
  if (plan.captures.length !== 1 || !PASSWORD_PATTERNS.has(plan.captures[0]!.patternId)) return null;
  const password = plan.captures[0]!.value;
  if (!password) return null;
  const rest = text.split(password).join(" ");
  return {
    shownText: plan.render((capture) => ({ id: capture.id, label: PROMPT_LABEL }))[0] ?? "",
    website: siteFrom(rest),
    username: usernameFrom(rest),
    password,
  };
}

type StagedPrefill = { ownerUserId: string; username: string; password: string; expiresAt: number };
const PREFILL_TTL_MS = 10 * 60 * 1_000;
const staged = new Map<string, StagedPrefill>();

/**
 * Hand a typed username and password to one save card, in memory only. A reload,
 * a lock, a hidden app, a new chat, sign-out or the card leaving drops it.
 */
export function stageLoginCardPrefill(offerId: string, input: { ownerUserId: string; username: string; password: string }): void {
  const now = Date.now();
  for (const [id, value] of staged) {
    if (value.expiresAt < now) staged.delete(id);
  }
  staged.set(offerId, { ...input, expiresAt: now + PREFILL_TTL_MS });
}

/** Take the prefill once; it is gone after this read. */
export function takeLoginCardPrefill(offerId: string, ownerUserId: string | null | undefined): { username: string; password: string } | null {
  const value = staged.get(offerId);
  staged.delete(offerId);
  if (!value || !ownerUserId || value.ownerUserId !== ownerUserId || value.expiresAt < Date.now()) return null;
  return { username: value.username, password: value.password };
}

/** Drop one card's staged prefill, when that card leaves. */
export function forgetLoginCardPrefill(offerId: string): void {
  staged.delete(offerId);
}

/** Drop every staged prefill: sign-out, lock, a hidden app or a new chat. */
export function forgetLoginCardPrefills(): void {
  staged.clear();
}
