/**
 * A send whose answer never arrived is remembered for this browser tab, so a refresh, a retry or a
 * switch to another mailbox cannot send the same words twice before the outcome is known. It holds
 * a short fingerprint, a time and the review's id, never mail text, and it is cleared the moment the outcome is.
 */

const PREFIX = "mail_send_attempt:";
/** Kept by mail-held-sends: the draft a send went out from, and that an email still waited. */
export const SENDING = "mail_held_send:";
export const WAITING = "mail_waiting_send:";
const pending = new Map<string, SendAttempt>();

export type SendAttempt = { since: number; proposalId?: string };

/** A short, stable fingerprint of what was approved (not reversible, never the text itself). */
export function fingerprintOf(...parts: string[]): string {
  let hash = 0x811c9dc5;
  for (const char of parts.join("\u0000")) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

const keyOf = (owner: string, connection: string, source: string, body: string) =>
  PREFIX + (/^[a-f0-9]{64}$/.test(body) ? body : fingerprintOf(owner, connection, source, body.trim()));

export function rememberAttempt(owner: string, connection: string, source: string, body: string, since: number, proposalId?: string) {
  try { sessionStorage.setItem(keyOf(owner, connection, source, body), JSON.stringify({ since, at: Date.now(), ...(proposalId ? { proposalId } : {}) })); } catch { pending.set(keyOf(owner, connection, source, body), { since, proposalId }); }
}

export function recallAttempt(owner: string, connection: string, source: string, body: string): SendAttempt | null {
  try {
    const raw = sessionStorage.getItem(keyOf(owner, connection, source, body));
    if (!raw) return pending.get(keyOf(owner, connection, source, body)) ?? null;
    const value = JSON.parse(raw) as { since?: number; at?: number; proposalId?: unknown };
    if (typeof value.since !== "number" || typeof value.at !== "number") {
      forgetAttempt(owner, connection, source, body);
      return null;
    }
    return { since: value.since, ...(typeof value.proposalId === "string" ? { proposalId: value.proposalId } : {}) };
  } catch { return pending.get(keyOf(owner, connection, source, body)) ?? null; }
}

export function forgetAttempt(owner: string, connection: string, source: string, body: string) {
  pending.delete(keyOf(owner, connection, source, body));
  try { sessionStorage.removeItem(keyOf(owner, connection, source, body)); } catch { /* Nothing to clear. */ }
}

/**
 * Signing out ends what this app remembers about sends. The iPhone app keeps its session storage then, so it
 * is cleared here. That an email stayed in Drafts is still told to the same owner, unless the account is gone.
 */
export function forgetSends(owner: string, { deleted = false } = {}) {
  pending.clear();
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(PREFIX) || key.startsWith(SENDING)) sessionStorage.removeItem(key);
    if (!deleted) return;
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(WAITING) && (JSON.parse(localStorage.getItem(key) ?? "null") as { owner?: string } | null)?.owner === owner) localStorage.removeItem(key);
    }
  } catch { /* Nothing to clear. */ }
}
