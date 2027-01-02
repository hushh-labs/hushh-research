import type { ChangeFailure } from "./mail-inbox-changes";
import type { InboxItem } from "./mail-inbox-list";
import type { MailInboxAction } from "./mail-inbox-model";
import { mailSection, type MailSection } from "./mail-inbox-sections";

/** Who a row is from. Mail the owner wrote names who it is to, never their own address read back to them. */
export function senderOf({ sender, sender_address, to, box }: InboxItem): string {
  if (sender_address && sender_address.toLowerCase() === box.address.toLowerCase()) return to ? `To: ${to}` : "Me";
  return sender.trim() || "Unknown sender";
}

/** Who an email is to, in short: "me" for the owner, then names, or addresses where there is no name. */
export function toLine(to: string, own: string): string {
  const people = to.match(/(?:"[^"]*"|[^,"])+/g) ?? [];
  return people.map((person) => {
    const address = (/<([^<>]+)>\s*$/.exec(person)?.[1] ?? person).trim();
    if (address.toLowerCase() === own.trim().toLowerCase()) return "me";
    return person.replace(/<[^<>]*>\s*$/, "").replaceAll('"', "").trim() || address;
  }).filter(Boolean).join(", ");
}

const NOTHING: Record<MailSection, string> = {
  inbox: "Your inbox is empty.", receipts: "No receipts in your mail.",
  sent: "No sent emails.", drafts: "No drafts.",
  starred: "No starred emails.", spam: "No spam.", trash: "Trash is empty.", label: "No emails with this label.",
};

/** What a section says while it has no rows to show. */
export function sectionCopy(section: MailSection) {
  const name = section === "inbox" ? "your inbox" : section === "label" ? "this label" : mailSection(section)!.label;
  return {
    loading: `Loading ${name}`, empty: NOTHING[section], failed: `Couldn’t load ${name}.`,
    outdated: `Your agent needs an update to show ${name}.`,
  };
}

/** One subject however many times it was answered or forwarded. */
export const plainSubject = (subject: string) => subject.replace(/^(?:\s*(?:re|fwd?)\s*:)+/i, "").trim().toLowerCase();

/** What a change says once it is made, or null when the row itself already shows it. */
export function changeCopy(action: MailInboxAction, count: number): string | null {
  const many = count > 1 ? `${count.toLocaleString()} ` : "";
  switch (action) {
    case "archive": return many ? `${many}archived` : "Archived";
    case "trash": return many ? `${many}moved to Trash` : "Moved to Trash";
    case "untrash": return many ? `${many}restored` : "Restored";
    case "mark_read": return many ? `${many}marked read` : null;
    case "mark_unread": return many ? `${many}marked unread` : null;
    default: return null;
  }
}

/** A change that did not happen, and where the conversation is now. Never worded as done. */
export function changeFailureCopy(action: MailInboxAction, why: Exclude<ChangeFailure, "permission">, failed: number): string {
  if (why === "unknown") return "Couldn’t confirm this change. Check Gmail.";
  if (why === "outdated") return "Your agent needs an update to do that. Nothing changed.";
  const what = failed > 1 ? `${failed.toLocaleString()} emails` : "this email";
  switch (action) {
    case "archive": return `Couldn’t archive ${what}. Back in the list.`;
    case "trash": return `Couldn’t delete ${what}. Back in the list.`;
    case "untrash": return `Couldn’t restore ${what}. Check Gmail.`;
    case "star": return `Couldn’t star ${what}. Try again.`;
    case "unstar": return `Couldn’t remove the star. Try again.`;
    case "mark_read": return `Couldn’t mark ${what} read. Try again.`;
    case "mark_unread": return `Couldn’t mark ${what} unread. Try again.`;
    default: return "Couldn’t undo this. Check Gmail.";
  }
}

/** "1 to 50 of 2,341", or "1 to 50" when the whole length is not known. */
export function rangeCopy(before: number, shown: number, total: number | null): string {
  if (!shown) return total === null ? "" : `0 of ${total.toLocaleString()}`;
  const range = `${(before + 1).toLocaleString()} to ${(before + shown).toLocaleString()}`;
  return total === null ? range : `${range} of ${Math.max(total, before + shown).toLocaleString()}`;
}
