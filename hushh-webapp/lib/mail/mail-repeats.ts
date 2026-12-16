import type { AttentionItem, BriefEvidence, BriefSignals, MailOrigin, UpdateItem } from "@/lib/mail/mail-brief-client";

/**
 * The same notice, or the same ask, arriving again is one row with how many times it came.
 *
 * The server already folds a repeat when the title and the line match word for word. Mail says the
 * same thing in slightly different words every time (a Google security alert comes as "access granted",
 * "access granted to Hushh" and "linked account security alert"), and those stayed as separate rows. This is the same
 * fold, read from the words that are on screen, so it also works on a brief that was saved before it existed.
 *
 * Pure and import-safe: no I/O, no clock. A fold is a projection for the screen. It never rewrites what was
 * stored, never completes or sends anything, and keeps the oldest row's id, so a snooze, a dismissal or a
 * reminder the owner already set on it still holds.
 *
 * When there is doubt nothing is folded. Two rows that differ in a number or a date (an amount, an invoice, a
 * quarter) are never one, and two rows that differ in the word that says what to do ("approve", "reject") are
 * not either.
 */

const STOP = new Set(
  (
    "a an the to of and or for in on at by with that this these those was were is are be been being has have had " +
    "you your yours we our it its from as into about please will can could would should may might also some any all " +
    "re fwd fw reports report said says"
  ).split(" "),
);

/** What a word is reduced to, so "granted" and "grant", "reports" and "report" count as one. */
function stem(word: string): string {
  let stemmed = word;
  if (stemmed.length > 5 && /(ing|ed)$/.test(stemmed)) stemmed = stemmed.replace(/(ing|ed)$/, "");
  if (stemmed.length > 3 && stemmed.endsWith("s") && !stemmed.endsWith("ss")) stemmed = stemmed.slice(0, -1);
  return stemmed;
}

type Reading = { words: Set<string>; numbers: string };

/** The words that carry the meaning, and separately every number or date, which must match exactly. */
function read(text: string | null | undefined): Reading {
  const words = new Set<string>();
  const numbers: string[] = [];
  for (const raw of (text ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!raw) continue;
    if (/\d/.test(raw)) {
      numbers.push(raw);
      continue;
    }
    if (raw.length < 2 || STOP.has(raw)) continue;
    words.add(stem(raw));
  }
  // In the order they are written: "2.4" and "4.2" are different amounts.
  return { words, numbers: numbers.join(" ") };
}

function overlap(a: ReadonlySet<string>, b: ReadonlySet<string>): { shared: number; union: number } {
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return { shared, union: a.size + b.size - shared };
}

const jaccard = (a: ReadonlySet<string>, b: ReadonlySet<string>) => {
  const { shared, union } = overlap(a, b);
  return union ? shared / union : 0;
};

/** Fewer meaningful words than this say too little to tell one thing from another ("Card a" and "Card b"). */
const MIN_WORDS = 2;

/** One says everything the other says and a little more, and enough is said for that to mean something. */
function contains(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size < 3) return false;
  for (const word of small) if (!large.has(word)) return false;
  return true;
}

const clean = (value: string | null | undefined) => (value ?? "").toLowerCase().replace(/[<>"]/g, " ").replace(/\s+/g, " ").trim();

/** The address inside `Name <address>`, when the header carries one. */
function addressOf(from: string | undefined): string {
  return /<([^>\s]+@[^>\s]+)>/.exec(from ?? "")?.[1]?.toLowerCase() ?? (/^\S+@\S+$/.test((from ?? "").trim()) ? (from ?? "").trim().toLowerCase() : "");
}

// A brief saved before a field existed can lack it, so a missing list is an empty one rather than a crash.
const proofs = (item: { evidence?: readonly BriefEvidence[] }): readonly BriefEvidence[] => item.evidence ?? [];

function samePerson(a: { person: string; evidence?: readonly BriefEvidence[] }, b: { person: string; evidence?: readonly BriefEvidence[] }): boolean {
  const nameA = clean(a.person);
  const nameB = clean(b.person);
  if (nameA && nameA === nameB) return true;
  const mailA = addressOf(proofs(a)[0]?.from);
  return Boolean(mailA) && mailA === addressOf(proofs(b)[0]?.from);
}

const originKey = (origin: MailOrigin | undefined) => (origin ? `${origin.account}/${origin.connection}` : "");

const LEVEL_TIER = { urgent: 0, important: 1, routine: 2, low: 3 } as const;
const tierOf = (item: { priority?: { level: keyof typeof LEVEL_TIER } }) => LEVEL_TIER[item.priority?.level ?? "routine"];

/** The newest message a row is about: its first proof, else the day it was read. */
const stampOf = (item: { evidence?: readonly BriefEvidence[]; on?: string }) => proofs(item)[0]?.on ?? item.on ?? "";

function unionEvidence(rows: readonly { evidence?: readonly BriefEvidence[]; on?: string }[], limit = 4): BriefEvidence[] {
  const seen = new Set<string>();
  const out: BriefEvidence[] = [];
  // Newest first, so the proof that opens is the latest message.
  for (const row of [...rows].reverse()) {
    for (const proof of proofs(row)) {
      const key = `${proof.sourceId}\u0000${clean(proof.quote)}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(proof);
      }
    }
  }
  return out.slice(0, limit);
}

function mergedSignals(rows: readonly { signals?: BriefSignals }[]): BriefSignals | undefined {
  const marks: BriefSignals = {};
  for (const row of rows) {
    if (row.signals?.starred) marks.starred = true;
    if (row.signals?.important) marks.important = true;
  }
  const reaction = [...rows].reverse().find((row) => row.signals?.reaction)?.signals?.reaction;
  if (reaction) marks.reaction = reaction;
  return Object.keys(marks).length ? marks : undefined;
}

const count = (row: { repeatCount?: number }) => (typeof row.repeatCount === "number" && row.repeatCount >= 1 ? row.repeatCount : 1);

/** Groups rows that say the same thing, keeping the order of each group's first row. */
function cluster<T>(rows: readonly T[], same: (a: T, b: T) => boolean): T[][] {
  const groups: T[][] = [];
  for (const row of rows) {
    const home = groups.find((group) => group.some((member) => same(member, row)));
    if (home) home.push(row);
    else groups.push([row]);
  }
  return groups;
}

// -- updates ------------------------------------------------------------------------------------

/** A notice that is only ever news of the same kind: an alert, a receipt, a confirmation. A change or an approval is a decision, so it needs the same words. */
const NEWS = new Set<UpdateItem["kind"]>(["confirmation", "received"]);

function sameNotice(a: UpdateItem, b: UpdateItem, cache: Map<UpdateItem, Reading>): boolean {
  if (originKey(a.origin) !== originKey(b.origin) || !samePerson(a, b)) return false;
  const readingOf = (item: UpdateItem) => {
    let reading = cache.get(item);
    if (!reading) cache.set(item, (reading = read(`${item.title} ${item.line}`)));
    return reading;
  };
  const one = readingOf(a);
  const two = readingOf(b);
  if (one.numbers !== two.numbers) return false;
  const news = NEWS.has(a.kind) && NEWS.has(b.kind);
  if (a.kind !== b.kind && !news) return false;
  if (one.words.size < MIN_WORDS || two.words.size < MIN_WORDS) return false;
  if (news) return jaccard(one.words, two.words) >= 0.5 || contains(read(a.title).words, read(b.title).words);
  return jaccard(one.words, two.words) >= 0.8;
}

/**
 * The updates with every repeat of one notice folded into one row, in the order of the first. The row shows the
 * newest message, keeps the oldest row's id, takes the strongest priority and says how many came.
 */
export function foldUpdateRepeats(updates: readonly UpdateItem[]): UpdateItem[] {
  const cache = new Map<UpdateItem, Reading>();
  return cluster(updates, (a, b) => sameNotice(a, b, cache)).map((group) => {
    if (group.length === 1) return group[0]!;
    const byAge = group.map((item, index) => ({ item, index })).sort((a, b) => stampOf(a.item).localeCompare(stampOf(b.item)) || a.index - b.index).map(({ item }) => item);
    const oldest = byAge[0]!;
    const newest = byAge[byAge.length - 1]!;
    const strongest = group.reduce((best, item) => (tierOf(item) < tierOf(best) ? item : best));
    const signals = mergedSignals(byAge);
    const { signals: _dropped, ...rest } = newest;
    void _dropped;
    return {
      ...rest,
      id: oldest.id,
      evidence: unionEvidence(byAge),
      repeatCount: group.reduce((sum, item) => sum + count(item), 0),
      ...(strongest.priority ? { priority: strongest.priority } : {}),
      ...(signals ? { signals } : {}),
    };
  });
}

// -- attention cards ----------------------------------------------------------------------------

function sameAsk(a: AttentionItem, b: AttentionItem, cache: Map<AttentionItem, { title: Reading; all: Reading }>): boolean {
  // Only the server has the complete body and distinct message proofs.
  if (a.repeatsVerified || b.repeatsVerified) return false;
  // One request, still open. A card that lists several requests is never folded into another.
  if ((a.obligations ?? []).length > 1 || (b.obligations ?? []).length > 1 || !proofs(a).length || !proofs(b).length) return false;
  if (a.kind !== b.kind || originKey(a.origin) !== originKey(b.origin) || !samePerson(a, b)) return false;
  if ((a.due?.date ?? "") !== (b.due?.date ?? "")) return false;
  const readingOf = (card: AttentionItem) => {
    let reading = cache.get(card);
    if (!reading) cache.set(card, (reading = { title: read(card.title), all: read(`${card.title} ${card.summary ?? ""}`) }));
    return reading;
  };
  const one = readingOf(a);
  const two = readingOf(b);
  if (one.all.numbers !== two.all.numbers || one.title.words.size < MIN_WORDS || two.title.words.size < MIN_WORDS) return false;
  return jaccard(one.title.words, two.title.words) >= 0.8 || contains(one.title.words, two.title.words);
}

/**
 * The cards with every repeat of one ask folded into one card, in the order of the first. The card keeps the
 * newest message (the draft answers the latest), the oldest card's id (what the owner already did to it holds),
 * the strongest priority and the sum of the counts.
 */
export function foldAttentionRepeats(cards: readonly AttentionItem[]): AttentionItem[] {
  const cache = new Map<AttentionItem, { title: Reading; all: Reading }>();
  return cluster(cards, (a, b) => sameAsk(a, b, cache)).map((group) => {
    if (group.length === 1) return group[0]!;
    const byAge = group.map((card, index) => ({ card, index })).sort((a, b) => stampOf(a.card).localeCompare(stampOf(b.card)) || a.index - b.index).map(({ card }) => card);
    const oldest = byAge[0]!;
    const newest = byAge[byAge.length - 1]!;
    const strongest = group.reduce((best, card) => (tierOf(card) < tierOf(best) ? card : best));
    const signals = mergedSignals(byAge);
    const { signals: _dropped, ...rest } = newest;
    void _dropped;
    return {
      ...rest,
      id: oldest.id,
      evidence: unionEvidence(byAge),
      repeatCount: group.reduce((sum, card) => sum + count(card), 0),
      ...(strongest.priority ? { priority: strongest.priority } : {}),
      ...(signals ? { signals } : {}),
    };
  });
}
