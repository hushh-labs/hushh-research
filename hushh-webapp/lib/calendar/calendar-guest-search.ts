/** One person the picker can offer: their address, and the name they go by when it is known. */
export type GuestOption = { email: string; name: string | null };

const plain = (value: string) => value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
const wordsOf = (value: string) => value.split(/[\s.,_+@-]+/).filter(Boolean);

/** How many letters a word of this length may have wrong. Short words must be exact, or everyone would match. */
const slipsFor = (length: number) => length >= 8 ? 2 : length >= 4 ? 1 : 0;

/** Whether two words are within `limit` letters: one missing, added, wrong, or two swapped. */
function closeTo(left: string, right: string, limit: number): boolean {
  if (Math.abs(left.length - right.length) > limit) return false;
  let before: number[] = [], row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= right.length; j += 1) {
      const same = left[i - 1] === right[j - 1];
      next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (same ? 0 : 1));
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) next[j] = Math.min(next[j]!, before[j - 2]! + 1);
    }
    if (Math.min(...next) > limit) return false;
    before = row; row = next;
  }
  return row[right.length]! <= limit;
}

/** How well someone answers what was typed: 4 starts with it, 3 a word starts with it, 2 contains it, 0 not at all. */
function directScore(query: string, option: GuestOption): number {
  const name = plain(option.name ?? ""), email = plain(option.email);
  if (name.startsWith(query) || email.startsWith(query)) return 4;
  const words = [...wordsOf(name), ...wordsOf(email)], typed = wordsOf(query);
  if (typed.length && typed.every(part => words.some(word => word.startsWith(part)))) return 3;
  return `${name} ${email}`.includes(query) ? 2 : 0;
}

/** A spelling slip in a name, or in the part of an address before the @. Never a guess from the domain. */
function nearScore(query: string, option: GuestOption): boolean {
  const words = [...wordsOf(plain(option.name ?? "")), ...wordsOf(plain(option.email.split("@")[0] ?? ""))];
  const typed = wordsOf(query);
  return typed.length > 0 && typed.every(part => words.some(word => word.startsWith(part)
    || closeTo(part, word, slipsFor(part.length)) || closeTo(part, word.slice(0, part.length), slipsFor(part.length))));
}

/**
 * The people to offer for what is typed: the best match first, and among equals the ones the owner meets
 * most. `near` means nobody matched and these only come close, so none of them may be picked for the owner.
 */
export function searchGuests<T extends GuestOption>(people: readonly T[], typed: string, familiarity: ReadonlyMap<string, number> = new Map()): { people: T[]; near: boolean } {
  const query = plain(typed);
  const met = (option: T) => familiarity.get(option.email.toLowerCase()) ?? 0;
  if (!query) return { people: [...people].sort((a, b) => met(b) - met(a)), near: false };
  const scored = people.map(option => ({ option, score: directScore(query, option) })).filter(item => item.score > 0);
  if (scored.length) return { people: scored.sort((a, b) => b.score - a.score || met(b.option) - met(a.option)).map(item => item.option), near: false };
  if (query.includes("@")) return { people: [], near: false };
  const close = people.filter(option => nearScore(query, option)).sort((a, b) => met(b) - met(a));
  return { people: close, near: close.length > 0 };
}
