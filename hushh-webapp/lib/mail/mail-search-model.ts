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

/** How many slips turn what was typed into this word, or into the start of it. Two letters swapped are one. */
function slips(typed: string, word: string): number {
  let before: number[] = [];
  let last = Array.from({ length: word.length + 1 }, (_, at) => at);
  for (let i = 1; i <= typed.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= word.length; j += 1) {
      const swapped = i > 1 && j > 1 && typed[i - 1] === word[j - 2] && typed[i - 2] === word[j - 1];
      row.push(Math.min(row[j - 1]! + 1, last[j]! + 1, last[j - 1]! + Number(typed[i - 1] !== word[j - 1]), swapped ? before[j - 2]! + 1 : Infinity));
    }
    [before, last] = [last, row];
  }
  return Math.min(...last);
}
/** A short word is too close to too many others, so it gets no guesses. Slips are rarely in the first letter. */
const allowed = (typed: string) => (typed.length < 4 ? 0 : typed.length < 8 ? 1 : 2);

/**
 * Everyone in mail that has been loaded, newest first seen first. In memory only: it belongs to the
 * open Inbox, which is dropped when the vault locks.
 */
export class MailPeople {
  private byAddress = new Map<string, MailPerson>();

  readonly add = (items: readonly Pick<InboxItem, "sender" | "sender_address" | "box">[]) => {
    for (const { sender, sender_address: given, box } of items) {
      const address = given?.trim().toLowerCase();
      if (!address || !/^[^\s"(){}]+@[^\s"(){}]+$/.test(address) || address === box.address.toLowerCase() || this.byAddress.has(address)) continue;
      this.byAddress.set(address, { name: sender.trim() || address, address });
    }
  };

  private *found(text: string, writable = false) {
    const typed = words(text);
    if (typed.length) for (const person of this.byAddress.values()) {
      const own = [...words(person.name), ...words(person.address)];
      if (!(writable && UNREAD_ADDRESS.test(person.address)) && typed.every((word) => own.some((part) => part.startsWith(word)))) yield person;
    }
  }

  /** Each address whose name or address has a word starting with every word typed. Gmail itself only matches whole words.
   *  `writable` leaves out addresses no one reads. */
  match(text: string, writable = false): MailPerson[] {
    return [...this.found(text, writable)].slice(0, MAX_PEOPLE);
  }

  /** The same people, one row for each name. `writable` leaves out addresses no one reads. */
  rows(text: string, writable = false): MailPerson[] {
    return together([...this.found(text, writable)]);
  }

  /** People whose name is a slip or two from what was typed, closest first. For when a search found nothing. */
  near(text: string): MailPerson[] {
    const typed = words(text);
    if (!typed.length || hasOperators(text) || this.match(text).length) return [];
    const close = [...this.byAddress.values()].flatMap((person) => {
      const own = words(person.name);
      const off = typed.map((word) => Math.min(...own.map((part) => (part[0] === word[0] ? slips(word, part) : Infinity))));
      return off.every((count, at) => count <= allowed(typed[at]!)) ? [{ person, off: off.reduce((sum, count) => sum + count, 0) }] : [];
    });
    return together(close.sort((a, b) => a.off - b.off).map(({ person }) => person));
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

/**
 * Emails with every word typed in the subject or the sender first, then those that have it only in their text.
 * Each part keeps its order.
 */
export function matchesFirst<T extends Pick<InboxItem, "subject" | "sender" | "sender_address">>(items: readonly T[], text: string): T[] {
  const split = (value: string) => value.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
  const typed = hasOperators(text) ? [] : split(text);
  const seen = (item: T) => {
    const own = split(`${item.subject} ${item.sender} ${item.sender_address ?? ""}`);
    return typed.every((word) => own.some((part) => part.startsWith(word)));
  };
  return typed.length ? [...items.filter(seen), ...items.filter((item) => !seen(item))] : [...items];
}

/** Whether a search is only words, which Gmail finds whole and outside Spam and Trash. */
export const isPlainSearch = ({ text, person }: MailSearch) => !person && Boolean(text.trim()) && !hasOperators(text);

/** The words of a search as Gmail takes them. `people` are those the typed letters stand for. */
export function mailSearchQuery({ text, person }: MailSearch, people: readonly MailPerson[] = []): string {
  const typed = text.trim().replace(/\s+/g, " ");
  if (person) {
    const own = addressesOf(person);
    const of = (count: number) => `{${["from", "to"].flatMap((word) => own.slice(0, count).map((address) => `${word}:${address}`)).join(" ")}}`;
    let count = own.length;
    // Long addresses: the last ones are left out. Without any, the search would find every email.
    while (count > 1 && of(count).length > MAX_QUERY) count -= 1;
    return of(count);
  }
  const query = typed && !hasOperators(typed) && people.length
    ? `{(${typed}) ${people.flatMap(addressesOf).map((address) => `from:${address}`).join(" ")}}`
    : typed;
  return query.length <= MAX_QUERY ? query : typed.slice(0, MAX_QUERY);
}

export const searchLabel = ({ text, person }: MailSearch) => person?.name ?? text.trim();
