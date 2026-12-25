/**
 * The Personal Wiki index (`one.memory.wiki.v3`) and the merge of older notes.
 *
 * The page text has one home: the paged memory.md (`_memory_v2`). This index
 * beside it records only what the text cannot say: when a fact was first saved and
 * from where, and which facts were removed. It holds ids, never the text again, and
 * is rebuilt on every save, so an app that does not know it cannot leave the two
 * disagreeing.
 *
 * Pure apart from hashing. The agent derives the same fact ids from its sealed copy
 * (`hushh_mcp/one_adk/memory_page_tools.py`); both sides test the same examples.
 */
import {
  MEMORY_V2_CORE_PAGES, MEMORY_V2_FOLDERS, MEMORY_V2_MAX_CHARS, MEMORY_V2_MAX_PAGES,
  insertMemoryV2Lines, isMemoryV2CorePage, onlyAddsTo, parseMemoryV2, repairMemoryV2, serializeMemoryV2, stampMemoryV2, todayIso,
  type MemoryV2Folder, type MemoryV2Page, type MemoryV2Revision,
} from "./memory-v2";
import { omitCredentialsFromMemory } from "./secret-span-guard";
import { soulFactKey } from "./soul-labelled-facts";

export const MEMORY_V3_SCHEMA = "one.memory.wiki.v3";
/** Private slot beside `_memory_v2` in the encrypted `one_memory` domain. */
export const MEMORY_V3_SLOT = "_memory_v3";
/** Newest kept. Far above real use. */
export const MEMORY_V3_MAX_TOMBSTONES = 4_000;

export type MemoryV3SourceKind = "chat" | "import" | "owner" | "older_notes" | "app";
export type MemoryV3Claim = {
  /** YYYY-MM-DD the fact was first saved. */
  observed_at: string;
  source: MemoryV3SourceKind;
  /** The uploaded file it came from. */
  source_id?: string;
};
export type MemoryV3Upload = { name: string; added_at: string;
  /** UTC time One first wrote the file up. Older entries have only the date. */
  compiled_at?: string };
export type MemoryV3Index = {
  schema_version: typeof MEMORY_V3_SCHEMA;
  /** By fact id. */
  claims: Record<string, MemoryV3Claim>;
  /** Uploaded files that at least one fact still comes from, by `wsr_` id. */
  sources: Record<string, MemoryV3Upload>;
  /** Ids of removed facts, newest first. */
  tombstones: string[];
};

const BULLET_RE = /^\s*[-*+]\s+(\S.*)$/;

/** Letters and digits of any script, so punctuation and case never make a second fact. */
export const factKeyOf = (text: string) =>
  text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();

async function shortHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].slice(0, 8).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
/** Not tied to a page, so moving a fact between pages neither removes nor re-adds it. */
export const memoryClaimId = async (statement: string) => `wcl_${await shortHash(`memory_claim|${factKeyOf(statement)}`)}`;

export function pageStatements(body: string): string[] {
  const seen = new Set<string>();
  return body.split("\n").flatMap((line) => {
    const text = BULLET_RE.exec(line)?.[1]?.trim();
    const key = text ? factKeyOf(text) : "";
    if (!text || !key || seen.has(key)) return [];
    seen.add(key);
    return [text];
  });
}

export function readMemoryV3(value: unknown): MemoryV3Index | null {
  if (!value || typeof value !== "object") return null;
  const index = value as Partial<MemoryV3Index>;
  if (index.schema_version !== MEMORY_V3_SCHEMA || !index.claims || typeof index.claims !== "object" ||
    !Array.isArray(index.tombstones)) return null;
  return { schema_version: MEMORY_V3_SCHEMA,
    sources: Object.fromEntries(Object.entries(index.sources ?? {}).filter(([, source]) =>
      typeof source?.name === "string" && typeof source?.added_at === "string")),
    claims: Object.fromEntries(Object.entries(index.claims).filter(([, claim]) =>
      typeof claim?.observed_at === "string" && typeof claim?.source === "string")),
    tombstones: index.tombstones.filter((id) => typeof id === "string") };
}

/** Rebuild the index from the text being saved, keeping what the last index knew about each fact. */
export async function reconcileMemoryV3(params: {
  previous: unknown;
  /** The document this save replaces, for an index that was never written or fell behind. */
  previousMarkdown: string;
  markdown: string;
  source: MemoryV3SourceKind;
  /** The file this save writes up. */
  upload?: { name: string; text: string };
  now?: Date;
}): Promise<MemoryV3Index> {
  const today = todayIso(params.now);
  const previous = readMemoryV3(params.previous);
  const datesOf = async (markdown: string) => {
    const parsed = markdown ? parseMemoryV2(repairMemoryV2(markdown)) : null;
    const facts = parsed?.ok ? parsed.pages.flatMap((page) =>
      pageStatements(page.body).map((statement) => ({ statement, date: page.updated ?? today }))) : [];
    return new Map(await Promise.all(facts.map(async ({ statement, date }) => [await memoryClaimId(statement), date] as const)));
  };
  const [before, after] = await Promise.all([datesOf(params.previousMarkdown), datesOf(params.markdown)]);
  const known = previous?.claims ?? {};
  // The same file uploaded twice is one source.
  const uploadId = params.upload ? `wsr_${await shortHash(`memory_upload|${params.upload.text}`)}` : null;
  // A fact saved before this index existed keeps its page's date and has no recorded origin.
  const claims = Object.fromEntries([...after.keys()].map((id): [string, MemoryV3Claim] => [id, known[id] ??
    (before.has(id) ? { observed_at: before.get(id)!, source: "app" } : { observed_at: today, source: params.source, ...(uploadId ? { source_id: uploadId } : {}) })]));
  const cited = new Set(Object.values(claims).map((claim) => claim.source_id));
  const uploads = { ...(uploadId ? { [uploadId]: { name: uploadName(params.upload!.name), added_at: today,
    compiled_at: (params.now ?? new Date()).toISOString() } } : {}), ...previous?.sources };
  // Once nothing from a file is left, its name goes too.
  const sources = Object.fromEntries(Object.entries(uploads).filter(([id]) => cited.has(id)));
  const tombstones = [...new Set([...Object.keys(known), ...before.keys(), ...(previous?.tombstones ?? [])])]
    .filter((id) => !after.has(id)).slice(0, MEMORY_V3_MAX_TOMBSTONES);
  return { schema_version: MEMORY_V3_SCHEMA, claims, sources, tombstones };
}

const uploadName = (name: string) => omitCredentialsFromMemory(name).replace(/\s+/g, " ").trim().slice(0, 120) || "Uploaded file";

/** The uploaded files a page's facts came from. */
export async function uploadsCitedBy(index: unknown, body: string): Promise<string[]> {
  const known = readMemoryV3(index);
  if (!known || !Object.keys(known.sources).length) return [];
  const ids = await Promise.all(pageStatements(body).map(memoryClaimId));
  return [...new Set(ids.flatMap((id) => known.sources[known.claims[id]?.source_id ?? ""]?.name ?? []))];
}

/** What the agent is told about facts beyond their text: fact ids, days and file names, never a file or its text. */
export type MemoryProvenance = {
  uploads: { name: string; compiledAt: string; factIds: string[] }[];
  /** The day (YYYY-MM-DD) each fact was first saved, by fact id. */
  firstSaved: Record<string, string>;
};
/** The agent's own limits (`pod_memory_document.py`). */
const MAX_UPLOADS_SENT = 200;
const MAX_UPLOAD_FACT_IDS_SENT = 4_000;
const MAX_FIRST_SAVED_SENT = 10_000;

export function memoryProvenance(index: unknown): MemoryProvenance | undefined {
  const known = readMemoryV3(index);
  if (!known) return undefined;
  const facts = new Map<string, string[]>();
  for (const [id, claim] of Object.entries(known.claims)) {
    if (claim.source_id && known.sources[claim.source_id])
      facts.set(claim.source_id, [...(facts.get(claim.source_id) ?? []), id]);
  }
  const uploads = [...facts].slice(0, MAX_UPLOADS_SENT).map(([id, factIds]) => {
    const { name, added_at, compiled_at } = known.sources[id]!;
    return { name, compiledAt: compiled_at ?? added_at, factIds: factIds.sort().slice(0, MAX_UPLOAD_FACT_IDS_SENT) };
  });
  // Sorted, so the same facts always make the same message.
  const firstSaved = Object.fromEntries(Object.entries(known.claims).map(([id, claim]) => [id, claim.observed_at] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, MAX_FIRST_SAVED_SENT));
  return { uploads, firstSaved };
}

/** About 2,000 tokens. One reads memory.md on every message, so details live on topic pages. */
export const MEMORY_INDEX_MAX_BYTES = 8_000;
/** Trimmed below the limit, so the next few saves move nothing. */
const MEMORY_INDEX_TARGET_BYTES = 6_000;
const MORE_FACTS = { slug: "more-facts", title: "More facts", folder: "notes" as const,
  body: "# More facts\n\n## Facts\n\n## Preferences\n\n## Commitments" };
const bytesOf = (text: string) => new TextEncoder().encode(text).length;

/**
 * Keep memory.md short by moving its oldest facts, word for word, to topic pages.
 * Preferences go to their topic first, then facts, then commitments. Text the owner
 * wrote by hand never moves, and the document is returned as it was unless every
 * line is still in it.
 */
export function fitMemoryIndex(markdown: string, now?: Date): { markdown: string; changedPages: string[] } {
  const unchanged = { markdown, changedPages: [] };
  const parsed = parseMemoryV2(markdown);
  const memory = parsed.ok ? parsed.pages.find((page) => page.slug === "memory") : undefined;
  if (!parsed.ok || !memory || memory.owner || bytesOf(memory.body) <= MEMORY_INDEX_MAX_BYTES) return unchanged;

  const lines = memory.body.split("\n");
  const facts: { from: number; to: number; heading: string | null; text: string; order: number }[] = [];
  let heading: string | null = null;
  let fenced = false;
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at]!;
    if (/^ {0,3}(?:```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    if (/^#{1,6}\s/.test(line)) { heading = line.trim(); continue; }
    if (!/^[-*+]\s+\S/.test(line)) continue;
    // A fact takes the indented lines under it along.
    let to = at + 1;
    while (to < lines.length && /^\s+\S/.test(lines[to]!)) to += 1;
    const text = lines.slice(at, to).join("\n");
    facts.push({ from: at, to, heading, text,
      order: preferenceTopicFor(text) ? 0 : /commitment/i.test(heading ?? "") ? 2 : 1 });
    at = to - 1;
  }

  let pages = parsed.pages;
  let size = bytesOf(memory.body);
  const gone = new Set<number>();
  const touched = new Set<string>();
  for (const fact of [...facts].sort((a, b) => a.order - b.order)) {
    if (size <= MEMORY_INDEX_TARGET_BYTES) break;
    const topic = preferenceTopicFor(fact.text);
    // The new page has only these sections; a fact from any other one is a plain fact.
    const section = MORE_FACTS.body.includes(`${fact.heading}\n`) || fact.heading === "## Commitments" ? fact.heading : "## Facts";
    const place = topic ? { ...topic, folder: "preferences" as const, body: `# ${topic.title}` } : MORE_FACTS;
    if (!pages.some((page) => page.slug === place.slug)) {
      if (pages.length >= MEMORY_V2_MAX_PAGES) continue;
      pages = [...pages, { ...place, updated: null, owner: false }];
    }
    pages = pages.map((page) => page.slug === place.slug
      ? { ...page, body: insertMemoryV2Lines(page.body, [{ heading: topic ? null : section, text: fact.text }]) } : page);
    for (let at = fact.from; at < fact.to; at += 1) gone.add(at);
    size -= bytesOf(fact.text) + 1;
    touched.add(place.slug);
  }
  if (!touched.size) return unchanged;
  const kept = lines.filter((_, at) => !gone.has(at)).join("\n");
  const next = stampMemoryV2(markdown, serializeMemoryV2(pages.map((page) => page.slug === "memory" ? { ...page, body: kept } : page)), now);
  const saved = new Set(next.split("\n").map((line) => line.trim()));
  const complete = parsed.pages.every((page) => page.body.split("\n").every((line) => saved.has(line.trim())));
  return complete && next.length <= MEMORY_V2_MAX_CHARS ? { markdown: next, changedPages: ["memory", ...touched] } : unchanged;
}

/** Where a lasting preference belongs. A closed list, so pages do not multiply. Health stays where it was. */
const PREFERENCE_TOPICS: ReadonlyArray<readonly [string, string, RegExp]> = [
  ["food", "Food and drink", /\b(?:food|eat|eating|coffee|tea|restaurants?|cuisine|vegetarian|vegan|cook(?:ing)?|meals?|breakfast|lunch|dinner|snacks?|spicy|drinks?|wine)\b/i],
  ["travel", "Travel", /\b(?:travel(?:ling|ing)?|flights?|fly(?:ing)?|airlines?|hotels?|trips?|aisle|window seat|airports?|vacations?|holidays?)\b/i],
  ["shopping", "Shopping", /\b(?:shop(?:ping|s)?|brands?|clothes|clothing|shoes?|sneakers|buy(?:s|ing)?|sizes?)\b/i],
  ["work", "Work", /\b(?:meetings?|work(?:ing)? hours|calendar|standups?|deep work|office|agendas?)\b/i],
  ["entertainment", "Music, films and reading", /\b(?:music|songs?|bands?|movies?|films?|shows?|books?|reading|podcasts?|games?|gaming)\b/i],
];
const PREFERENCE_RE = /\b(?:prefers?|preferred|favou?rites?|likes?|loves?|enjoys?|hates?|dislikes?|avoids?)\b/i;

/** The topic page for a preference, or null when it should stay on memory.md. */
export function preferenceTopicFor(statement: string): { slug: string; title: string } | null {
  if (!PREFERENCE_RE.test(statement)) return null;
  const topic = PREFERENCE_TOPICS.find(([, , words]) => words.test(statement));
  return topic ? { slug: `preferences-${topic[0]}`, title: topic[1] } : null;
}

export type OlderNotePage = {
  /** `memory`, `identity` or `soul` for the classic files; anything else is a wiki page title. */
  target: "memory" | "identity" | "soul" | "wiki";
  title: string;
  folder?: string | null;
  text: string;
};
export type OlderNotesMerge = {
  markdown: string;
  /** Facts the merge would add, for the owner to look at first. */
  added: string[];
  /** Left out because the owner removed the fact, or today's memory says something else. */
  removedOrReplaced: number;
  /** Left out because the memory is full. They stay in the older store. */
  noRoom: number;
};

const LABEL_RE = /^([^:\n]{1,64}?)\s*:\s*\S/;
const slugOf = (title: string) =>
  title.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64).replace(/-+$/, "");

/** Every line that says something: bullets, and plain sentences outside headings and code. */
function noteStatements(text: string): string[] {
  let fenced = false;
  return omitCredentialsFromMemory(text).split("\n").flatMap((line) => {
    if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; return []; }
    const trimmed = line.trim();
    if (fenced || !trimmed || /^(?:#{1,6}\s|<!--|---|\|)/.test(trimmed)) return [];
    const statement = (BULLET_RE.exec(line)?.[1] ?? trimmed).replace(/\s+/g, " ").trim();
    return factKeyOf(statement) && !statement.includes("[credential omitted]") ? [statement] : [];
  });
}

/**
 * Add what older stores still hold to today's memory. Only ever adds: today's
 * text wins over an older value for the same label, and a fact the owner
 * removed or changed since stays out. Running it twice adds nothing.
 */
export async function mergeOlderNotes(params: {
  current: string;
  older: readonly OlderNotePage[];
  deletedFactLabels: readonly string[];
  index: unknown;
  revisions: readonly MemoryV2Revision[];
  now?: Date;
}): Promise<OlderNotesMerge> {
  const current = repairMemoryV2(params.current);
  const unchanged = { markdown: params.current, added: [], removedOrReplaced: 0, noRoom: 0 };
  const parsed = parseMemoryV2(current);
  if (!parsed.ok) return unchanged;
  let pages: MemoryV2Page[] = parsed.pages;
  const linesOf = (page: MemoryV2Page) => noteStatements(page.body);
  const present = new Set(pages.flatMap(linesOf).map(factKeyOf));
  const labels = new Set(pages.flatMap(linesOf).flatMap((line) => LABEL_RE.exec(line)?.[1] ?? []).map(soulFactKey));
  const deleted = new Set(params.deletedFactLabels.map(soulFactKey));
  const tombstones = new Set(readMemoryV3(params.index)?.tombstones ?? []);
  const seenBefore = new Set(params.revisions.flatMap(({ markdown }) => {
    const revision = parseMemoryV2(repairMemoryV2(markdown));
    return revision.ok ? revision.pages.flatMap(linesOf).map(factKeyOf) : [];
  }));

  const added: string[] = [];
  let removedOrReplaced = 0;
  let noRoom = 0;
  let size = serializeMemoryV2(pages).length;
  for (const note of params.older) {
    for (const statement of noteStatements(note.text)) {
      const key = factKeyOf(statement);
      if (present.has(key)) continue;
      const label = LABEL_RE.exec(statement)?.[1];
      const labelKey = label ? soulFactKey(label) : null;
      if ((labelKey && (deleted.has(labelKey) || labels.has(labelKey))) || seenBefore.has(key) || tombstones.has(await memoryClaimId(statement))) {
        removedOrReplaced += 1;
        continue;
      }
      const place = placeFor(note, statement);
      const exists = pages.some((page) => page.slug === place.slug);
      const cost = statement.length + 4 + (exists ? 0 : place.slug.length + place.title.length + 96);
      if (size + cost > MEMORY_V2_MAX_CHARS || (!exists && pages.length >= MEMORY_V2_MAX_PAGES)) {
        noRoom += 1;
        continue;
      }
      if (!exists) pages = [...pages, { slug: place.slug, folder: place.folder, updated: null, owner: false,
        title: place.title, body: `# ${place.title}` }];
      pages = pages.map((page) => page.slug === place.slug
        ? { ...page, body: insertMemoryV2Lines(page.body, [{ heading: place.heading, text: `- ${statement}` }]) } : page);
      size += cost;
      present.add(key);
      // One value per profile label. Elsewhere "Trip: Rome" and "Trip: Oslo" are two facts.
      if (labelKey && (note.target === "identity" || note.target === "soul")) labels.add(labelKey);
      added.push(statement);
    }
  }
  if (!added.length) return { ...unchanged, removedOrReplaced, noRoom };
  const markdown = stampMemoryV2(current, serializeMemoryV2(pages), params.now);
  const merged = parseMemoryV2(markdown);
  // The promise above, checked: every page and line of today's memory is still there.
  const kept = merged.ok && markdown.length <= MEMORY_V2_MAX_CHARS && parsed.pages.every((page) => {
    const after = merged.pages.find((candidate) => candidate.slug === page.slug);
    return after !== undefined && onlyAddsTo(page.body, after.body);
  });
  if (!kept) throw new Error("OLDER_NOTES_MERGE_UNSAFE");
  return { markdown, added, removedOrReplaced, noRoom };
}

function placeFor(note: OlderNotePage, statement: string):
  { slug: string; title: string; folder: MemoryV2Folder | null; heading: string | null } {
  if (note.target === "identity") return { slug: "identity", title: "identity.md", folder: null, heading: "## Owner Profile" };
  if (note.target === "soul") return { slug: "soul", title: "soul.md", folder: null, heading: "## Operating Principles" };
  if (note.target === "memory") {
    const topic = preferenceTopicFor(statement);
    if (topic) return { ...topic, folder: "preferences", heading: null };
    return { slug: "memory", title: "memory.md", folder: null,
      heading: PREFERENCE_RE.test(statement) ? "## Preferences" : "## Facts" };
  }
  const slug = slugOf(note.title);
  // A wiki page called "Memory" is not the core file, and a title with no Latin letters has no slug.
  if (!slug || isMemoryV2CorePage(slug) || (MEMORY_V2_CORE_PAGES as readonly string[]).includes(slug.replace(/-md$/, "")))
    return { slug: "memory", title: "memory.md", folder: null, heading: "## Facts" };
  const folder = (note.folder ?? "").toLowerCase().split("/")[0]!;
  return { slug, title: note.title.replace(/\s+/g, " ").trim().slice(0, 120),
    folder: (MEMORY_V2_FOLDERS as readonly string[]).includes(folder) ? (folder as MemoryV2Folder) : "notes", heading: null };
}
