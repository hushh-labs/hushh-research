import { addressesOf, type MailFilterPerson, type MailFilters } from "./mail-filters";
import type { InboxItem } from "./mail-inbox-list";

export type MailPerson = MailFilterPerson;
/** What the owner asked for. It is never put in a URL or a log. */
export type MailSearch = { text: string; person: MailPerson | null; filters: MailFilters };
export const NO_SEARCH: MailSearch = { text: "", person: null, filters: {} };

/** The longest query the private agent takes. */
const MAX_QUERY = 512;
const MAX_PEOPLE = 3;
/** The most addresses the private agent takes for one person. */
const MAX_ADDRESSES = 5;
const words = (text: string) => text.toLowerCase().split(/[\s@._+-]+/).filter(Boolean);
/** The owner's own search operators. A search with one is left as they wrote it. */
const hasOperators = (text: string) => /[(){}":]|\bOR\b/.test(text);
/** An address no one reads, so nobody writes to it. */
const UNREAD_ADDRESS = /^(?:[^@]*[._+-])?(?:no[._-]?reply|do[._-]?not[._-]?reply|mailer-daemon|notifications?|bounces?)(?:[._+-][^@]*)?@/;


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

  /**
   * People whose name or address has a word starting with every word typed. Gmail itself only matches whole words.
   * `writable` leaves out addresses no one reads.
   */
  match(text: string, writable = false): MailPerson[] {
    const typed = words(text);
    if (!typed.length) return [];
    return together([...this.byAddress.values()].filter((person) => {
      const own = [...words(person.name), ...words(person.address)];
      return !(writable && UNREAD_ADDRESS.test(person.address)) && typed.every((word) => own.some((part) => part.startsWith(word)));
    }));
  }
}

/** One row for each name, with every address that goes with it. */
function together(people: readonly MailPerson[]): MailPerson[] {
  const byName = new Map<string, MailPerson>();
  for (const person of people) {
    const name = person.name.toLowerCase().replace(/\s+/g, " ");
    const first = byName.get(name);
    if (!first) byName.set(name, person);
    else if (addressesOf(first).length < MAX_ADDRESSES) byName.set(name, { ...first, also: [...first.also ?? [], person.address] });
  }
  return [...byName.values()].slice(0, MAX_PEOPLE);
}

/** The words of a search as Gmail takes them. `people` are those the typed letters stand for. */
export function mailSearchQuery({ text, person }: MailSearch, people: readonly MailPerson[] = []): string {
  const typed = text.trim().replace(/\s+/g, " ");
  const query = person
    ? `{${["from", "to"].flatMap((word) => addressesOf(person).map((address) => `${word}:${address}`)).join(" ")}}`
    : typed && !hasOperators(typed) && people.length
      ? `{(${typed}) ${people.flatMap(addressesOf).map((address) => `from:${address}`).join(" ")}}`
      : typed;
  return query.length <= MAX_QUERY ? query : typed.slice(0, MAX_QUERY);
}

export const searchLabel = ({ text, person }: MailSearch) => person?.name ?? text.trim();
