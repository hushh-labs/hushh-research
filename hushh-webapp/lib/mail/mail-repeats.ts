import type { AttentionItem, UpdateItem } from "@/lib/mail/mail-brief-client";

/**
 * Repeat grouping is owned exclusively by the backend (`mail_repeats.py` via
 * `MailboxLedger.view` and `mail_saved_brief.py`).
 *
 * Keeping a single authoritative grouping rule on the server guarantees the
 * Mail page list, Chat brief, Day brief, and displayed counts agree 1:1 with
 * zero divergent client-side second-judgment folding on similar subjects or
 * fuzzy title overlap.
 */

/** Preserves the server-grouped update projection verbatim without mutating input. */
export function foldUpdateRepeats(updates: readonly UpdateItem[]): UpdateItem[] {
  return [...updates];
}

/** Preserves the server-grouped attention projection verbatim without mutating input. */
export function foldAttentionRepeats(cards: readonly AttentionItem[]): AttentionItem[] {
  return [...cards];
}
