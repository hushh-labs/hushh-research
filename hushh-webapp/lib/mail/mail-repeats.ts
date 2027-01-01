import type { AttentionItem, BriefEvidence, BriefSignals, MailOrigin, UpdateItem } from "@/lib/mail/mail-brief-client";

/**
 * Attention-card repeat grouping is owned exclusively by the backend (`mail_repeats.py`
 * via `MailboxLedger.view` and `mail_saved_brief.py`), so the Mail page list, Chat brief,
 * Day brief, and displayed counts agree 1:1 with zero divergent client-side re-folding on
 * similar subjects or fuzzy title overlap.
 *
 * Recent update notices (informational news rows, never numbered obligations) still fold
 * differently-worded repeats of the same notice (for example, repeated Google security
 * alerts from the same mailbox/sender with identical numbers) into one row carrying
 * `repeatCount` while preserving distinct amounts, dates, kinds, and mailboxes.
 */

const STOP = new Set(
  (
    "a an the to of and or for in on at by with that this these those was were is are be been being has have had " +
    "you your yours we our it its from as into about please will can could would should may might also some any all " +
    "re fwd fw reports report said says"
  ).split(" "),
);

function stem(word: string): string {
  let stemmed = word;
  if (stemmed.length > 5 && /(ing|ed)$/.test(stemmed)) stemmed = stemmed.replace(/(ing|ed)$/, "");
  if (stemmed.length > 3 && stemmed.endsWith("s") && !stemmed.endsWith("ss")) stemmed = stemmed.slice(0, -1);
  return stemmed;
}

type Reading = { words: Set<string>; numbers: string };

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

const MIN_WORDS = 2;

function contains(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size < 3) return false;
  for (const word of small) if (!large.has(word)) return false;
  return true;
}

const clean = (value: string | null | undefined) => (value ?? "").toLowerCase().replace(/[<>"]/g, " ").replace(/\s+/g, " ").trim();

function addressOf(from: string | undefined): string {
  return /<([^>\s]+@[^>\s]+)>/.exec(from ?? "")?.[1]?.toLowerCase() ?? (/^\S+@\S+$/.test((from ?? "").trim()) ? (from ?? "").trim().toLowerCase() : "");
}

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

const stampOf = (item: { evidence?: readonly BriefEvidence[]; on?: string }) => proofs(item)[0]?.on ?? item.on ?? "";

function unionEvidence(rows: readonly { evidence?: readonly BriefEvidence[]; on?: string }[], limit = 4): BriefEvidence[] {
  const seen = new Set<string>();
  const out: BriefEvidence[] = [];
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

function cluster<T>(rows: readonly T[], same: (a: T, b: T) => boolean): T[][] {
  const groups: T[][] = [];
  for (const row of rows) {
    const home = groups.find((group) => group.some((member) => same(member, row)));
    if (home) home.push(row);
    else groups.push([row]);
  }
  return groups;
}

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
 * Folds repeated informational update notices (same mailbox, sender, numbers, and notice meaning)
 * into one row keeping the oldest id, newest message, strongest priority, and summed `repeatCount`.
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

/** Preserves the server-grouped attention projection verbatim without mutating input. */
export function foldAttentionRepeats(cards: readonly AttentionItem[]): AttentionItem[] {
  return [...cards];
}
