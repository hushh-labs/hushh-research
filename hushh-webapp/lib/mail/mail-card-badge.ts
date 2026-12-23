import type { WhyLine } from "./mail-why-lines";
import type { BriefPriority, BriefSignals } from "./mail-brief-client";

/**
 * What a Mail card says about how much it matters, kept in one place so every card on every path
 * (the shared hub brief and the private pod brief both draw the same card) reads the same.
 *
 * Two independent things can say "this matters": the product's own judgement (`priority`, always with
 * the reason it gave) and what the owner's mailbox says (a star, Gmail's important mark, an emoji
 * reaction). A card shows ONE of them, the strongest, so the owner never reads the same fact twice.
 * Nothing here weighs, creates or changes anything: it only chooses what to show.
 */
export type CardBadgeKind = "urgent" | "important" | "starred" | "marked_important" | "reaction";
export type CardBadge = { kind: CardBadgeKind; label: string };

/** Only what the product justified is marked: urgent and important, each with the reason it gave. */
export function markedPriority(
  priority: BriefPriority | undefined,
): { level: "urgent" | "important"; label: string; why: string } | null {
  if (!priority || !priority.why) return null;
  if (priority.level === "urgent") return { level: "urgent", label: "Urgent", why: priority.why };
  if (priority.level === "important") return { level: "important", label: "Important", why: priority.why };
  return null;
}

/** The first word of a sender's name, for short lines like "Maya reacted". */
export function firstName(name: string): string {
  const head = (name.split(/[,<]/)[0] ?? "").trim().split(/\s+/)[0] ?? "";
  return head || "them";
}

/**
 * The single badge for a card, strongest first: Urgent, Important (both the product's own, with a
 * reason), then what the mailbox says: Starred, Marked important, a reaction. Gmail's "important" mark
 * is only shown when nothing stronger already says it, so "Important" and "Marked important" can never
 * sit on the same card. The detail behind the badge is in {@link cardNotes}.
 */
export function cardBadge(priority: BriefPriority | undefined, signals: BriefSignals | undefined): CardBadge | null {
  const mark = markedPriority(priority);
  if (mark) return { kind: mark.level, label: mark.label };
  if (signals?.starred) return { kind: "starred", label: "Starred" };
  if (signals?.important) return { kind: "marked_important", label: "Marked important" };
  if (signals?.reaction) {
    return { kind: "reaction", label: `${firstName(signals.reaction.by)} reacted ${signals.reaction.emoji}` };
  }
  return null;
}

/** Every fact behind the badge, as rows for "Why this?", including the ones the badge did not need. */
export function cardNotes(priority: BriefPriority | undefined, signals: BriefSignals | undefined): WhyLine[] {
  const notes: string[] = [];
  const mark = markedPriority(priority);
  if (signals?.starred) notes.push("You starred this conversation.");
  if (signals?.important) notes.push(mark ? "Your mailbox marks it important too." : "Your mailbox marks it important.");
  if (signals?.reaction) notes.push(`${firstName(signals.reaction.by)} reacted ${signals.reaction.emoji}.`);
  return [
    ...(mark ? [{ label: mark.label, text: mark.why }] : []),
    ...(notes.length ? [{ label: "Mailbox", text: notes.join(" ") }] : []),
  ];
}
