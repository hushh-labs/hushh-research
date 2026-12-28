import type { MailFolder } from "./mail-inbox-model";

/**
 * The lists of email. The Inbox lists everything in it. Receipts are found in all mail by the agent. Starred, Drafts, Spam and Trash are found the way a search finds them, so any agent can list them.
 */
export const mailSections = [
  { value: "inbox", label: "Inbox", list: { folder: "inbox" }, gmail: "inbox" },
  { value: "starred", label: "Starred", list: { folder: "all", query: "is:starred" }, gmail: "starred" },
  { value: "receipts", label: "Receipts", list: { folder: "receipts" }, gmail: "search/category%3Apurchases" },
  { value: "sent", label: "Sent", list: { folder: "sent" }, gmail: "sent" },
  { value: "drafts", label: "Drafts", list: { folder: "all", query: "in:drafts" }, gmail: "drafts" },
  { value: "spam", label: "Spam", list: { folder: "all", query: "in:spam" }, gmail: "spam" },
  { value: "trash", label: "Trash", list: { folder: "all", query: "in:trash" }, gmail: "trash" },
] as const satisfies readonly {
  value: string; label: string; list: { folder: MailFolder; query?: string };
  /** Where Gmail itself keeps the same mail. */
  gmail: string;
}[];

/** One of the owner's own labels. Which one is kept beside the place, because it is Gmail's and not a list of ours. */
const labelSection = { value: "label", label: "Label", list: { folder: "label" }, gmail: "inbox" } as const;

export type MailSection = (typeof mailSections)[number]["value"] | "label";
/** Everywhere Mail can be: a section, the Overview, or Follow-ups. */
export type MailPlace = MailSection | "overview" | "followups";

export const mailSection = (value: string) => [...mailSections, labelSection].find((section) => section.value === value);
export const mailList = (place: MailPlace): MailSection | null => mailSection(place)?.value ?? null;
/** Where archiving removes a conversation and a snooze hides one. */
export const inInbox = (place: MailPlace) => place === "inbox";

/** The top tabs. */
export const mailTabs = [
  { value: "overview", label: "Overview" }, { value: "inbox", label: "Inbox" }, { value: "followups", label: "Follow-ups" },
] as const satisfies readonly { value: MailPlace; label: string }[];
export type MailTab = (typeof mailTabs)[number]["value"];
/** The tab a place belongs to: every list of email is under the Inbox. */
export const mailTab = (place: MailPlace): MailTab => (place === "overview" || place === "followups" ? place : "inbox");

/** What the menu beside search offers under the Inbox tab. Main is everything in the Inbox. */
export const inboxMenu = [
  { value: "inbox", label: "Main" }, { value: "starred", label: "Starred" },
  { value: "receipts", label: "Receipts" }, { value: "sent", label: "Sent" }, { value: "drafts", label: "Drafts" },
  { value: "spam", label: "Spam" }, { value: "trash", label: "Trash" },
] as const satisfies readonly { value: MailSection; label: string }[];
export const placeLabel = (place: MailPlace) => mailSection(place)?.label ?? mailTabs.find(({ value }) => value === place)!.label;
/** The tabs as they read at a place: the middle one names the list that is open, like the banner under it. */
export const tabsAt = (place: MailPlace, name: string = placeLabel(place)) => mailTabs.map((tab) => (tab.value === "inbox" && mailList(place) ? { ...tab, label: name } : tab));
