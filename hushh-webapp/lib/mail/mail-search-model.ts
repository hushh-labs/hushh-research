import type { MailFilterPerson, MailFilters } from "./mail-filters";
import type { InboxItem } from "./mail-inbox-list";

export type MailPerson = MailFilterPerson;
/** What the owner asked for. It is never put in a URL or a log. */
export type MailSearch = { text: string; person: MailPerson | null; filters: MailFilters };
export const NO_SEARCH: MailSearch = { text: "", person: null, filters: {} };

/** The longest query the private agent takes. */
const MAX_QUERY = 512;
const MAX_PEOPLE = 3;
const words = (text: string) => text.toLowerCase().split(/[\s@._+-]+/).filter(Boolean);

/**
 * Everyone in mail that has been loaded, newest first seen first. In memory only: it belongs to the
 * open Inbox, which is dropped when the vault locks.
 */
export class MailPeople {
  private byAddress = new Map<string, MailPerson>();

  readonly add = (items: readonly InboxItem[]) => {
    for (const { sender, sender_address: given, box } of items) {
      const address = given?.trim().toLowerCase();
      if (!address || !/^[^\s"(){}]+@[^\s"(){}]+$/.test(address) || address === box.address.toLowerCase() || this.byAddress.has(address)) continue;
      this.byAddress.set(address, { name: sender.trim() || address, address });
    }
  };

  /** People whose name or address has a word starting with every word typed. Gmail itself only matches whole words. */
  match(text: string): MailPerson[] {
    const typed = words(text);
    if (!typed.length) return [];
    return [...this.byAddress.values()].filter((person) => {
      const own = [...words(person.name), ...words(person.address)];
      return typed.every((word) => own.some((part) => part.startsWith(word)));
    }).slice(0, MAX_PEOPLE);
  }
}

/** The words of a search as Gmail takes them. `people` are those the typed letters stand for. */
export function mailSearchQuery({ text, person }: MailSearch, people: readonly MailPerson[] = []): string {
  const typed = text.trim().replace(/\s+/g, " ");
  // The owner's own operators are left as they wrote them.
  const plain = !/[(){}":]|\bOR\b/.test(typed);
  const query = person
    ? `{from:${person.address} to:${person.address}}`
    : typed && plain && people.length
      ? `{(${typed}) ${people.map(({ address }) => `from:${address}`).join(" ")}}`
      : typed;
  return query.length <= MAX_QUERY ? query : typed.slice(0, MAX_QUERY);
}

export const searchLabel = ({ text, person }: MailSearch) => person?.name ?? text.trim();
