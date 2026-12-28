/** Someone a list is narrowed to: picked from mail already read, or typed as a name or an address. */
export type MailFilterPerson = { name: string; address: string; /** Their other addresses. */ also?: readonly string[] };
/** What narrows a list of email. The private agent checks each value and puts it in Gmail's words. */
export type MailFilters = { days?: 7 | 30 | 365; attachment?: boolean; unread?: boolean; to?: MailFilterPerson; from?: MailFilterPerson };
export type MailFilterKey = keyof MailFilters;

export const mailTimes = [
  { days: 7, label: "Last 7 days" },
  { days: 30, label: "Last 30 days" },
  { days: 365, label: "Last year" },
] as const;
/** The filters each list offers, in the order they are shown. The Inbox has tabs instead. */
export const mailListFilters = {
  sent: ["days", "attachment", "to"],
  drafts: ["days", "attachment"],
  label: ["days", "attachment", "from", "unread"],
  results: ["days", "attachment", "from", "to", "unread"],
} as const satisfies Record<string, readonly MailFilterKey[]>;
/** Gmail's own word for the owner, in every mailbox. */
export const ME: MailFilterPerson = { name: "me", address: "me" };

export const isFiltered = (filters: MailFilters) => Object.values(filters).some(Boolean);

/** The filters that are on, in the words on their buttons. */
export function filterNames({ days, attachment, unread, to, from }: MailFilters): string[] {
  return [
    mailTimes.find((time) => time.days === days)?.label, attachment && "Has attachment",
    to && `To ${to.name}`, from && `From ${from.name}`, unread && "Unread",
  ].filter((name): name is string => Boolean(name));
}

/** What was typed as a person the agent will accept, or null when nothing in it could name anyone. */
export function typedPerson(text: string): MailFilterPerson | null {
  const name = text.replace(/["\\\p{Cc}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 160).trim();
  return /[\p{L}\p{N}]/u.test(name) ? { name, address: name } : null;
}

export const addressesOf = ({ address, also = [] }: MailFilterPerson): string[] => [address, ...also];
const forAgent = (person: MailFilterPerson) => (person.also?.length ? addressesOf(person) : person.address);

/** As the private agent takes them. */
export const filtersForAgent = ({ days, attachment, unread, to, from }: MailFilters) => ({
  ...(days && { newer_than_days: days }), ...(attachment && { has_attachment: true }), ...(unread && { unread: true }),
  ...(to && { to: forAgent(to) }), ...(from && { from: forAgent(from) }),
});

/** Time and attachments ride in the page's address. A person never does: who someone writes to is private. */
export function putFiltersInAddress(address: URLSearchParams, { days, attachment }: MailFilters) {
  if (days) address.set("days", String(days));
  else address.delete("days");
  if (attachment) address.set("attachment", "1");
  else address.delete("attachment");
}
export function filtersInAddress(address: URLSearchParams): MailFilters {
  const days = mailTimes.find((time) => String(time.days) === address.get("days"))?.days;
  return { ...(days && { days }), ...(address.get("attachment") === "1" && { attachment: true }) };
}
