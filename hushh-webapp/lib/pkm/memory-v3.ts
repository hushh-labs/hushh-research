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
  MEMORY_V2_CORE_PAGES, MEMORY_V2_FEED_PAGE, MEMORY_V2_FOLDERS, MEMORY_V2_MAX_CHARS, MEMORY_V2_MAX_PAGES,
  insertMemoryV2Lines, isMemoryV2CorePage, onlyAddsTo, parseMemoryV2, repairMemoryV2, serializeMemoryV2, stampMemoryV2, stripMemoryV2MatchingLines, todayIso,
  type MemoryV2Folder, type MemoryV2Page, type MemoryV2Revision,
} from "./memory-v2";
import { omitCredentialsFromMemory } from "./secret-span-guard";
import { soulFactKey } from "./soul-labelled-facts";

export const MEMORY_V3_SCHEMA = "one.memory.wiki.v3";
/** Private slot beside `_memory_v2` in the encrypted `one_memory` domain. */
export const MEMORY_V3_SLOT = "_memory_v3";
/** Versioned root sibling slot for page sensitivity labels (never inside Markdown markers). */
export const MEMORY_SENSITIVITY_SLOT = "_memory_sensitivity";
export const MEMORY_SENSITIVITY_SCHEMA = "one.memory.sensitivity.v1";
export type MemoryPageSensitivity = "private" | "standard";
export type MemorySensitivitySlot = {
  schema_version: typeof MEMORY_SENSITIVITY_SCHEMA;
  /** Keyed by page slug (or `wpg_` id). Missing/unknown fails closed to private. */
  pages: Record<string, MemoryPageSensitivity>;
};
const PRIVATE_SENSITIVITY_FOLDERS = new Set<string>(["health", "financial", "relationships", "career", "identity"]);
/** Folders that ALWAYS remain private regardless of stale or mismatched sensitivity labels. */
export const HARD_PRIVATE_MEMORY_FOLDERS: ReadonlySet<string> = PRIVATE_SENSITIVITY_FOLDERS;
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
  /** Subset of tombstones explicitly forgotten (scrubbed from _revisions and blocked on Restore). */
  forgotten?: string[];
  /** True once removals exceeded the bounded tombstone cap; blocks older-note reimports to prevent resurrection. */
  forgotten_overflow?: boolean;
  /** Constant-size 65,536-bit (8 KB) Bloom filter covering all overflowed forgotten IDs beyond the 4,000 list cap. */
  overflow_bloom?: string;
  /** Claim IDs explicitly re-added by the owner after overflowing into `overflow_bloom` (cleared if re-forgotten). */
  readded_over_bloom?: string[];
};

const OVERFLOW_BLOOM_BYTES = 8_192; // 65,536 bits = 4 independent 16-bit slices per wcl_<16 hex> SHA-256 id

function decodeOverflowBloom(encoded: string | undefined): Uint8Array | null {
  if (!encoded || typeof encoded !== "string") return null;
  try {
    const raw = typeof atob === "function"
      ? Uint8Array.from(atob(encoded), (ch) => ch.charCodeAt(0))
      : Uint8Array.from(Buffer.from(encoded, "base64"));
    return raw.length === OVERFLOW_BLOOM_BYTES ? raw : null;
  } catch {
    return null;
  }
}

function encodeOverflowBloom(bytes: Uint8Array): string {
  if (typeof btoa === "function") {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
    return btoa(binary);
  }
  return Buffer.from(bytes).toString("base64");
}

function claimIdBloomSlots(id: string): [number, number, number, number] | null {
  const hex = id.startsWith("wcl_") ? id.slice(4) : id;
  if (!/^[a-f0-9]{16}$/i.test(hex)) return null;
  return [
    parseInt(hex.slice(0, 4), 16),
    parseInt(hex.slice(4, 8), 16),
    parseInt(hex.slice(8, 12), 16),
    parseInt(hex.slice(12, 16), 16),
  ];
}

function addIdsToOverflowBloom(existing: string | undefined, ids: readonly string[]): string | undefined {
  if (!ids.length) return existing;
  const bytes = decodeOverflowBloom(existing) ?? new Uint8Array(OVERFLOW_BLOOM_BYTES);
  let mutated = false;
  for (const id of ids) {
    const slots = claimIdBloomSlots(id);
    if (!slots) continue;
    for (const bit of slots) {
      bytes[bit >> 3] = (bytes[bit >> 3] ?? 0) | (1 << (bit & 7));
    }
    mutated = true;
  }
  return mutated ? encodeOverflowBloom(bytes) : existing;
}

export function overflowBloomHasId(encoded: string | undefined, id: string): boolean {
  const bytes = decodeOverflowBloom(encoded);
  if (!bytes) return false;
  const slots = claimIdBloomSlots(id);
  if (!slots) return false;
  return slots.every((bit) => ((bytes[bit >> 3] ?? 0) & (1 << (bit & 7))) !== 0);
}

const BULLET_RE = /^\s*[-*+]\s+(\S.*)$/;

const WORD_RE = /[\p{L}\p{M}\p{N}]/u;
const DIGIT_RE = /\p{Nd}/u;
const plainKeyOf = (text: string) =>
  text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();

/** A symbol that can change what a fact says, or a space. `_sign` in the agent has the same rules. */
function signOf(char: string, before: string, after: string, onlyStar: boolean): string {
  // A minus, or a grade: "-5" and "A-", not "well-known".
  if (/[\p{Pd}\u2212]/u.test(char)) return (WORD_RE.test(before) ? !WORD_RE.test(after) : DIGIT_RE.test(after)) ? " - " : " ";
  if (/[%\u2030]/.test(char) || (/[\p{Sc}\p{Sm}\p{So}]/u.test(char) && !/[|~]/.test(char))) return ` ${char} `;
  if (char === "#" && (WORD_RE.test(before) || WORD_RE.test(after))) return " # ";
  // "A*". Two or more are bold or italic.
  if (char === "*" && onlyStar && WORD_RE.test(before)) return " * ";
  // 9.5 is not 9-5.
  if (/[.,:/']/.test(char) && DIGIT_RE.test(before) && DIGIT_RE.test(after)) return char;
  return " ";
}

/** Case, spacing and ordinary punctuation never make a second fact. A meaningful symbol does. */
export function factKeyOf(text: string): string {
  if (!plainKeyOf(text)) return "";
  const chars = [...text.normalize("NFKC").toLowerCase()];
  const onlyStar = chars.filter((char) => char === "*").length === 1;
  return chars.map((char, at) => WORD_RE.test(char) ? char : signOf(char, chars[at - 1] ?? " ", chars[at + 1] ?? " ", onlyStar))
    .join("").trim().replace(/\s+/g, " ");
}

async function shortHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].slice(0, 8).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
/** Stable page id matching Python `memory_page_tools.memory_page_id(slug)`. */
export const memoryPageId = async (slug: string) => `wpg_${await shortHash(`memory_page|${slug.trim().toLowerCase()}`)}`;

/** Not tied to a page, so moving a fact between pages neither removes nor re-adds it. */
export const memoryClaimId = async (statement: string) => `wcl_${await shortHash(`memory_claim|${factKeyOf(statement)}`)}`;

/** The id this fact had while ids ignored symbols. Saved indexes and receipts can still hold it. */
export const olderMemoryClaimId = async (statement: string) => `wcl_${await shortHash(`memory_claim|${plainKeyOf(statement)}`)}`;

const STANDALONE_WIKI_LINK_RE = /^\[\[[^\[\]\r\n]+\]\]$/;

function extractStatementText(line: string): string | null {
  const bullet = BULLET_RE.exec(line)?.[1]?.trim();
  if (bullet) return STANDALONE_WIKI_LINK_RE.test(bullet) ? null : bullet;
  const trimmed = line.trim();
  if (!trimmed || /^(?:#|<!--|```|~~~)/.test(trimmed) || STANDALONE_WIKI_LINK_RE.test(trimmed)) return null;
  return trimmed;
}

export function pageStatements(body: string): string[] {
  const seen = new Set<string>();
  return body.split("\n").flatMap((line) => {
    const text = extractStatementText(line);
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
    tombstones: index.tombstones.filter((id) => typeof id === "string"),
    ...(Array.isArray(index.forgotten) ? { forgotten: index.forgotten.filter((id) => typeof id === "string") } : {}),
    ...(index.forgotten_overflow === true ? { forgotten_overflow: true } : {}),
    ...(typeof index.overflow_bloom === "string" ? { overflow_bloom: index.overflow_bloom } : {}),
    ...(Array.isArray(index.readded_over_bloom)
      ? { readded_over_bloom: index.readded_over_bloom.filter((id) => typeof id === "string") }
      : {}) };
}

/** Rebuild the index and return unbounded removal sets for complete pre-truncation scrubbing. */
export async function reconcileMemoryV3WithScrub(params: {
  previous: unknown;
  /** The document this save replaces, for an index that was never written or fell behind. */
  previousMarkdown: string;
  markdown: string;
  source: MemoryV3SourceKind;
  /** True when this save is an explicit forget or pure deletion that must scrub revision history. */
  forget?: boolean;
  /** The file this save writes up. */
  upload?: { name: string; text: string };
  now?: Date;
}): Promise<{
  index: MemoryV3Index;
  scrubTombstones: string[];
  scrubForgotten: string[];
  justOverflowed: boolean;
  forgottenTruncated: boolean;
}> {
  const today = todayIso(params.now);
  const previous = readMemoryV3(params.previous);
  const datesOf = async (markdown: string) => {
    const parsed = markdown ? parseMemoryV2(repairMemoryV2(markdown)) : null;
    const facts = parsed?.ok ? parsed.pages
      .filter((page) => page.slug !== MEMORY_V2_FEED_PAGE)
      .flatMap((page) =>
        pageStatements(page.body).map((statement) => ({ statement, date: page.updated ?? today }))) : [];
    return new Map(await Promise.all(facts.map(async ({ statement, date }) =>
      [await memoryClaimId(statement), { date, older: await olderMemoryClaimId(statement) }] as const)));
  };
  const [before, after] = await Promise.all([datesOf(params.previousMarkdown), datesOf(params.markdown)]);
  const known = { ...previous?.claims };
  // Give what an older id recorded to the fact it was about. When it could be either of
  // two saved facts, neither gets it. It is not a removal, so it never becomes a tombstone.
  for (const [id, { older }] of before) {
    if (older === id || before.has(older)) continue;
    const claim = previous?.claims[older];
    if (claim && !known[id] && [...before.values()].filter((fact) => fact.older === older).length === 1) known[id] = claim;
    delete known[older];
  }
  // Compare normalized body facts, never page markers, dates or headings. A move
  // is harmless. Only a direct owner edit may restore a removed fact.
  if (params.source !== "owner" && previous) {
    const removed = new Set(previous.tombstones);
    const readdedExempt = new Set(previous.readded_over_bloom ?? []);
    for (const [id, { older }] of after) {
      if (before.has(id)) continue;
      // An older id may be this very fact, so a removal it recorded still holds (including >4,000 overflow Bloom).
      if (
        [id, ...(before.has(older) ? [] : [older])].some(
          (past) =>
            removed.has(past) ||
            Object.hasOwn(known, past) ||
            (overflowBloomHasId(previous.overflow_bloom, past) && !readdedExempt.has(past)),
        )
      ) {
        throw new Error("MEMORY_REMOVED_FACT");
      }
    }
  }
  // The same file uploaded twice is one source.
  const uploadId = params.upload ? `wsr_${await shortHash(`memory_upload|${params.upload.text}`)}` : null;
  // A fact saved before this index existed keeps its page's date and has no recorded origin.
  const claims = Object.fromEntries([...after.keys()].map((id): [string, MemoryV3Claim] => [id, known[id] ??
    (before.has(id) ? { observed_at: before.get(id)!.date, source: "app" } : { observed_at: today, source: params.source, ...(uploadId ? { source_id: uploadId } : {}) })]));
  const cited = new Set(Object.values(claims).map((claim) => claim.source_id));
  const uploads = { ...(uploadId ? { [uploadId]: { name: uploadName(params.upload!.name), added_at: today,
    compiled_at: (params.now ?? new Date()).toISOString() } } : {}), ...previous?.sources };
  // Once nothing from a file is left, its name goes too.
  const sources = Object.fromEntries(Object.entries(uploads).filter(([id]) => cited.has(id)));
  const newlyRemoved = [...new Set([...Object.keys(known), ...before.keys()])].filter((id) => !after.has(id));
  const unboundedTombstones = [...new Set([...newlyRemoved, ...(previous?.tombstones ?? [])])]
    .filter((id) => !after.has(id));
  const tombstones = unboundedTombstones.slice(0, MEMORY_V3_MAX_TOMBSTONES);
  const priorForgotten = (previous?.forgotten ?? []).filter((id) => !after.has(id));
  const unboundedForgotten = params.forget
    ? [...new Set([...newlyRemoved, ...priorForgotten])]
    : priorForgotten;
  const overflowTombstones = unboundedTombstones.slice(MEMORY_V3_MAX_TOMBSTONES);
  const overflowForgotten = unboundedForgotten.slice(MEMORY_V3_MAX_TOMBSTONES);
  // Transition-only flag: drop pre-overflow revisions ONCE when the 4,000 cap is first crossed,
  // never again on later ordinary corrections (which retain newer scrubbed revisions).
  const justOverflowed =
    previous?.forgotten_overflow !== true && (overflowTombstones.length > 0 || overflowForgotten.length > 0);
  const forgottenTruncated = justOverflowed || previous?.forgotten_overflow === true;
  const overflowBloom = addIdsToOverflowBloom(previous?.overflow_bloom, [...overflowTombstones, ...overflowForgotten]);
  const forgotten = unboundedForgotten.slice(0, MEMORY_V3_MAX_TOMBSTONES);
  const newlyRemovedSet = new Set(newlyRemoved);
  const readdedSet = new Set((previous?.readded_over_bloom ?? []).filter((id) => !newlyRemovedSet.has(id)));
  if (params.source === "owner" && overflowBloom) {
    for (const [id, { older }] of after) {
      if (overflowBloomHasId(overflowBloom, id)) readdedSet.add(id);
      if (older !== id && overflowBloomHasId(overflowBloom, older)) readdedSet.add(older);
    }
  }
  const readdedOverBloom = [...readdedSet].slice(0, MEMORY_V3_MAX_TOMBSTONES);
  const index: MemoryV3Index = {
    schema_version: MEMORY_V3_SCHEMA,
    claims,
    sources,
    tombstones,
    ...(forgotten.length ? { forgotten } : {}),
    ...(forgottenTruncated ? { forgotten_overflow: true } : {}),
    ...(overflowBloom ? { overflow_bloom: overflowBloom } : {}),
    ...(readdedOverBloom.length ? { readded_over_bloom: readdedOverBloom } : {}),
  };
  return {
    index,
    scrubTombstones: unboundedTombstones,
    scrubForgotten: unboundedForgotten,
    justOverflowed,
    forgottenTruncated,
  };
}

/** Rebuild the index from the text being saved, keeping what the last index knew about each fact. */
export async function reconcileMemoryV3(params: Parameters<typeof reconcileMemoryV3WithScrub>[0]): Promise<MemoryV3Index> {
  return (await reconcileMemoryV3WithScrub(params)).index;
}

const uploadName = (name: string) => omitCredentialsFromMemory(name).replace(/\s+/g, " ").trim().slice(0, 120) || "Uploaded file";

/** Read the separate versioned root sensitivity slot. Null when absent or malformed.
 * Folds key aliases/casing, retains the strictest ("private") label on collision, and fails closed
 * on unknown or non-"standard" values. */
export function readMemorySensitivity(value: unknown): MemorySensitivitySlot | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<MemorySensitivitySlot>;
  if (raw.schema_version !== MEMORY_SENSITIVITY_SCHEMA || !raw.pages || typeof raw.pages !== "object") return null;
  const pages: Record<string, MemoryPageSensitivity> = {};
  for (const [rawSlug, rawLabel] of Object.entries(raw.pages)) {
    const slug = rawSlug.trim().toLowerCase();
    if (!slug) continue;
    const norm = typeof rawLabel === "string" ? rawLabel.trim().toLowerCase() : "";
    const effective: MemoryPageSensitivity = norm === "standard" ? "standard" : "private";
    pages[slug] = pages[slug] === "private" || effective === "private" ? "private" : "standard";
  }
  return { schema_version: MEMORY_SENSITIVITY_SCHEMA, pages };
}

/** Deterministic structural markers for sensitive non-credential personal facts (mirrors backend memory_page_tools.py). */
const SENSITIVE_MEMORY_LINE_PATTERNS: readonly RegExp[] = [
  // Medical / health history, conditions, medications, allergies
  /\b(?:osteoarthritis|stent|bypass|blood\s+thinner|aspirin|cardiolog\w*|heart\s+disease|kidney\s+safety|renal|allerg(?:y|ies|ic)|prescription|diagnosis|diagnosed|surgery|medication|dosage|blood\s+pressure|insulin|diabetes|asthma|chemotherapy|biopsy)\b/i,
  // Compensation, equity, deposits, financial spend, banking
  /(?:\$\s?\d[\d,]*(?:\.\d{1,2})?(?:\s*[kmb])?|\b(?:salary|annual\s+salary|base\s+pay|compensation|equity|vesting|stipend|security\s+deposit|billing\s+spend|net\s+worth|bank\s+account|routing\s+number|tax\s+return|gross\/net\s+spend\w*|cloud\s+spend|infrastructure\s+spend\w*)\b|\b\d+(?:\.\d+)?%\s*equity\b)/i,
  // Immigration, visa, work authorization, DSO / SEVP
  /\b(?:f-?1\b|stem\s+opt|opt\s+ead|sevp|i-?983|h-?1b|o-?1\b|eb-?1a|green\s+card|e-?verify|dso\b|visa\s+status|biometrics|unemployment\s+days|immigration)\b/i,
  // Precise home unit or street address
  /(?:\b(?:unit|apt|apartment|suite)\s*#?\s*[a-z0-9-]*\d+[a-z0-9-]*\b|\b\d{1,5}\s+[a-z0-9.'-]+\s+(?:lane|ln|street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|court|ct|way|place|pl|parkway|pkwy)\b)/i,
  // Direct personal/work email addresses or US phone numbers
  /(?:\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b|\b(?:\+1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b)/i,
];

const PRIVATE_CORE_REDACTION_LINE =
  "- [Private detail held in memory; open with search_wiki or read_wiki_page when relevant]";

const STRUCTURAL_CORE_HEADING_RE = /^(?:#\s+(?:memory|identity|soul|style)(?:\.md)?|##\s+(?:Facts|Preferences|Commitments|Owner Profile|Context & Work|Current Goals|Persona|Operating Principles|Voice & Pacing|Formatting & Punctuation))$/i;

/** True when a single Markdown line inside a parsed page body carries sensitive personal details
 * (including custom subheadings, HTML comments, and indented/lowercase fake page markers). */
export function isSensitiveMemoryLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || STRUCTURAL_CORE_HEADING_RE.test(trimmed)) return false;
  return SENSITIVE_MEMORY_LINE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/** True when any line in a page body carries sensitive non-credential personal details. */
export function hasSensitiveMemoryWording(body: string): boolean {
  if (!body) return false;
  return body.split(/\r?\n/).some((line) => isSensitiveMemoryLine(line));
}

/** Withhold sensitive lines that landed on core `memory` or `identity` pages on legacy transports. */
export function sanitizeCorePageBodyForLegacyTurn(body: string, slug: string): string {
  if (slug !== "memory" && slug !== "identity") return body;
  const lines = body.split(/\r?\n/);
  const kept: string[] = [];
  let redacted = false;
  let placeholderEmitted = false;
  for (const line of lines) {
    if (isSensitiveMemoryLine(line)) {
      redacted = true;
      if (!placeholderEmitted) {
        kept.push(PRIVATE_CORE_REDACTION_LINE);
        placeholderEmitted = true;
      }
      continue;
    }
    kept.push(line);
  }
  return redacted ? kept.join("\n") : body;
}

/**
 * Reconcile page sensitivity labels as a separate versioned root sibling slot.
 * Sensitive folders (`health`, `financial`, `relationships`, `career`, `identity`) and pages
 * containing sensitive wording default fail-closed to `"private"`; existing explicit labels are
 * preserved across saves.
 */
export function reconcileMemorySensitivity(params: {
  previous: unknown;
  markdown: string;
  pageIdsBySlug?: Readonly<Record<string, string>>;
  /** Optional explicit privacy levels for core pages (memory/identity/soul/style); stricter "private" wins. */
  corePagePrivacy?: Readonly<Record<string, MemoryPageSensitivity>>;
}): MemorySensitivitySlot {
  const existing = readMemorySensitivity(params.previous)?.pages ?? {};
  const parsed = params.markdown ? parseMemoryV2(repairMemoryV2(params.markdown)) : null;
  const pages: Record<string, MemoryPageSensitivity> = {};
  if (parsed?.ok) {
    for (const page of parsed.pages) {
      if (isMemoryV2CorePage(page.slug)) continue;
      const folder = page.folder ?? "notes";
      if (PRIVATE_SENSITIVITY_FOLDERS.has(folder) || hasSensitiveMemoryWording(page.body)) {
        pages[page.slug] = "private";
      } else {
        const bySlug = existing[page.slug.toLowerCase()];
        const pageId = params.pageIdsBySlug?.[page.slug]?.toLowerCase();
        const byId = pageId ? existing[pageId] : undefined;
        // Resolve both folded slug and wpg_ id keys, always preserving the stricter ("private") decision.
        if (bySlug === "private" || byId === "private") {
          pages[page.slug] = "private";
        } else {
          pages[page.slug] = bySlug ?? byId ?? (folder === "notes" ? "private" : "standard");
        }
      }
    }
  }
  const coreSlugs = new Set<string>(Object.keys(params.corePagePrivacy ?? {}));
  for (const slug of Object.keys(existing)) {
    if (isMemoryV2CorePage(slug)) coreSlugs.add(slug);
  }
  for (const rawSlug of coreSlugs) {
    const slug = rawSlug.trim().toLowerCase();
    if (!isMemoryV2CorePage(slug)) continue;
    const prev = existing[slug];
    const requested = params.corePagePrivacy?.[slug] ?? params.corePagePrivacy?.[rawSlug];
    if (prev === "private" || requested === "private") {
      pages[slug] = "private";
    } else if (prev === "standard" || requested === "standard") {
      pages[slug] = "standard";
    }
  }
  return { schema_version: MEMORY_SENSITIVITY_SCHEMA, pages };
}

/** Async wrapper resolving `wpg_` page IDs so ID-keyed private labels are preserved across saves. */
export async function reconcileMemorySensitivityWithIds(params: {
  previous: unknown;
  markdown: string;
  corePagePrivacy?: Readonly<Record<string, MemoryPageSensitivity>>;
}): Promise<MemorySensitivitySlot> {
  const parsed = params.markdown ? parseMemoryV2(repairMemoryV2(params.markdown)) : null;
  const pageIdsBySlug: Record<string, string> = {};
  if (parsed?.ok) {
    await Promise.all(
      parsed.pages
        .filter((page) => !isMemoryV2CorePage(page.slug))
        .map(async (page) => {
          pageIdsBySlug[page.slug] = await memoryPageId(page.slug);
        }),
    );
  }
  return reconcileMemorySensitivity({ ...params, pageIdsBySlug });
}

/**
 * Remove any bullet matching current tombstones across all pages (or a single named page).
 * Ensures Forget strips `# Feed`, scrubs `_revisions`, and stops Restore from resurrecting removed facts.
 */
export async function filterMarkdownAgainstTombstones(
  markdown: string,
  tombstones: readonly string[],
  options?: { onlySlug?: string; overflowBloom?: string; exemptIds?: ReadonlySet<string> },
): Promise<{ markdown: string; removedCount: number }> {
  if (!tombstones.length && !options?.overflowBloom) return { markdown, removedCount: 0 };
  const removed = new Set(tombstones);
  const exempt = options?.exemptIds;
  const parsed = parseMemoryV2(repairMemoryV2(markdown));
  if (!parsed.ok) return { markdown, removedCount: 0 };
  // Collect EVERY raw statement (bullets AND standalone prose lines; never deduplicate before hashing)
  // and match by canonical factKeyOf so equivalent spellings in older revisions are all scrubbed.
  const statements = parsed.pages
    .filter((page) => !options?.onlySlug || page.slug === options.onlySlug)
    .flatMap((page) =>
      page.body.split("\n").flatMap((line) => {
        const text = extractStatementText(line);
        return text && factKeyOf(text) ? [text] : [];
      }),
    );
  if (!statements.length) return { markdown, removedCount: 0 };
  const fencedKeys = new Set<string>();
  await Promise.all(statements.map(async (statement) => {
    const [id, older] = await Promise.all([memoryClaimId(statement), olderMemoryClaimId(statement)]);
    const bloomHit =
      (overflowBloomHasId(options?.overflowBloom, id) && !exempt?.has(id)) ||
      (overflowBloomHasId(options?.overflowBloom, older) && !exempt?.has(older));
    if (removed.has(id) || removed.has(older) || bloomHit) {
      fencedKeys.add(factKeyOf(statement));
    }
  }));
  if (!fencedKeys.size) return { markdown, removedCount: 0 };
  return stripMemoryV2MatchingLines(markdown, (statement) => fencedKeys.has(factKeyOf(statement)), options);
}

/** Atomically scrub all saved `_revisions` snapshots (up to 20) against current tombstones and overflow Bloom. */
export async function scrubRevisionsAgainstTombstones(
  revisions: readonly MemoryV2Revision[],
  tombstones: readonly string[],
  options?: { overflowBloom?: string; exemptIds?: ReadonlySet<string> },
): Promise<MemoryV2Revision[]> {
  if (!revisions.length || (!tombstones.length && !options?.overflowBloom)) return [...revisions];
  return Promise.all(revisions.map(async (revision) => {
    const filtered = await filterMarkdownAgainstTombstones(revision.markdown, tombstones, options);
    return filtered.removedCount > 0 ? { ...revision, markdown: filtered.markdown } : revision;
  }));
}

/** The uploaded files a page's facts came from. */
export async function uploadsCitedBy(index: unknown, body: string): Promise<string[]> {
  const known = readMemoryV3(index);
  if (!known || !Object.keys(known.sources).length) return [];
  const claims = await Promise.all(pageStatements(body).map(async (statement) =>
    known.claims[await memoryClaimId(statement)] ?? known.claims[await olderMemoryClaimId(statement)]));
  return [...new Set(claims.flatMap((claim) => known.sources[claim?.source_id ?? ""]?.name ?? []))];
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

export const MEMORY_INDEX_MAX_TOKENS = 2_000;
/** One unit per UTF-8 byte bounds byte-based tokenizers without a local model vocabulary. */
export const MEMORY_INDEX_MAX_BYTES = MEMORY_INDEX_MAX_TOKENS;
const MORE_FACTS = { slug: "more-facts", title: "More facts", folder: "notes" as const,
  body: "# More facts\n\n## Facts\n\n## Preferences\n\n## Commitments" };
const bytesOf = (text: string) => new TextEncoder().encode(text).length;

/**
 * Keep memory.md short by moving its oldest facts, word for word, to topic pages.
 * Preferences go to their topic first, then facts, then commitments. Text the owner
 * wrote by hand never moves, and the document is returned as it was unless every
 * line is still in it.
 */
export function fitMemoryIndex(markdown: string, now?: Date, previousMarkdown?: string,
  countTokens?: (body: string) => number): { markdown: string; changedPages: string[] } {
  const unchanged = { markdown, changedPages: [] };
  const parsed = parseMemoryV2(markdown);
  const memory = parsed.ok ? parsed.pages.find((page) => page.slug === "memory") : undefined;
  if (!parsed.ok || !memory || memory.owner) return unchanged;
  const fits = (body: string) => {
    const count = countTokens?.(body);
    return count !== undefined && Number.isSafeInteger(count) && count > 0
      ? count <= MEMORY_INDEX_MAX_TOKENS : bytesOf(body) <= MEMORY_INDEX_MAX_BYTES;
  };
  const oversized = !fits(memory.body);
  // During capture route new preferences even in a short index. Leave every
  // existing line alone unless the index actually needs compaction.
  const previous = previousMarkdown ? parseMemoryV2(previousMarkdown) : null;
  const existing = previous?.ok ? new Set(previous.pages.flatMap(page => pageStatements(page.body)).map(factKeyOf)) : null;
  if (!oversized && !existing) return unchanged;

  const lines = memory.body.split("\n");
  const facts: { from: number; to: number; heading: string | null; text: string; order: number }[] = [];
  let heading: string | null = null;
  let fence = "";
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at]!;
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (delimiter) {
      const marker = delimiter[1]!;
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && !delimiter[2]!.trim()) fence = "";
      continue;
    }
    if (fence) continue;
    if (/^#{1,6}\s/.test(line)) { heading = line.trim(); continue; }
    if (!/^[-*+]\s+\S/.test(line)) continue;
    // A fact takes the indented lines under it along.
    let to = at + 1;
    while (to < lines.length && /^\s+\S/.test(lines[to]!) && !/^ {1,3}(?:`{3,}|~{3,})/.test(lines[to]!)) to += 1;
    const text = lines.slice(at, to).join("\n");
    facts.push({ from: at, to, heading, text,
      order: preferenceTopicFor(text) ? 0 : /commitment/i.test(heading ?? "") ? 2 : 1 });
    at = to - 1;
  }

  if (fence) return unchanged;

  // Reserve destinations before choosing which facts can safely leave the index.
  const destinations = new Map(parsed.pages.map(page => [page.slug, page]));
  const moves = facts.sort((a, b) => a.order - b.order).flatMap(fact => {
    const topic = preferenceTopicFor(fact.text);
    const fresh = Boolean(topic && existing && !existing.has(factKeyOf(fact.text.split("\n")[0]!)));
    if (!fresh && !oversized) return [];
    const place = topic ? { ...topic, folder: "preferences" as const, body: `# ${topic.title}` } : MORE_FACTS;
    const destination = destinations.get(place.slug);
    if (destination?.owner || (destination && destination.folder !== place.folder)) return [];
    if (!destination) {
      if (destinations.size >= MEMORY_V2_MAX_PAGES) return [];
      destinations.set(place.slug, { ...place, updated: null, owner: false });
    }
    const section = fact.heading === "## Preferences" || fact.heading === "## Commitments" ? fact.heading : "## Facts";
    return [{ ...fact, fresh, slug: place.slug, heading: topic ? null : section }];
  });
  if (!moves.length) return unchanged;

  // Token boundaries change across edits. Count whole candidate bodies, never subtract fact counts.
  const remaining = (prefix: number) => {
    const gone = new Set<number>();
    const links = new Set<string>();
    moves.forEach(({ from, to, fresh, slug }, i) => {
      if (!fresh && i >= prefix) return;
      for (let at = from; at < to; at += 1) gone.add(at);
      links.add(`[[${slug}]]`);
    });
    const body = lines.filter((_, at) => !gone.has(at)).join("\n").trim();
    const missing = [...links].filter(link => !body.includes(link));
    return [body, ...missing].filter(Boolean).join("\n\n");
  };
  let low = 0;
  let high = oversized ? moves.length : 0;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (fits(remaining(middle))) high = middle;
    else low = middle + 1;
  }
  const kept = remaining(low);
  if (!fits(kept)) return unchanged;

  // Batch insertions by section so large imports do not repeatedly rewrite a growing page.
  const additions = new Map<string, Map<string | null, string[]>>();
  moves.forEach(({ fresh, slug, heading, text }, i) => {
    if (!fresh && i >= low) return;
    const sections = additions.get(slug) ?? new Map<string | null, string[]>();
    const entries = sections.get(heading) ?? [];
    entries.push(text);
    sections.set(heading, entries);
    additions.set(slug, sections);
  });
  const pages = parsed.pages.slice();
  for (const [slug, sections] of additions) {
    const page = destinations.get(slug)!;
    const body = insertMemoryV2Lines(page.body, Array.from(sections, ([heading, entries]) => ({ heading, text: entries.join("\n") })));
    const index = pages.indexOf(page);
    pages[index < 0 ? pages.length : index] = { ...page, body };
  }
  const next = stampMemoryV2(markdown, serializeMemoryV2(pages.map((page) => page.slug === "memory" ? { ...page, body: kept } : page)), now);
  const saved = parseMemoryV2(next);
  if (!saved.ok || next.length > MEMORY_V2_MAX_CHARS) return unchanged;
  const orientation = saved.pages.find(page => page.slug === "memory");
  if (!orientation || !fits(orientation.body)) return unchanged;
  const counts = new Map<string, number>();
  for (const page of saved.pages) {
    for (const line of page.body.split("\n")) counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  for (const page of parsed.pages) {
    for (const line of page.body.split("\n")) {
      if (!line.trim()) continue;
      const left = counts.get(line);
      if (!left) return unchanged;
      counts.set(line, left - 1);
    }
  }
  return { markdown: next, changedPages: ["memory", ...additions.keys()] };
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
  const priorIndex = readMemoryV3(params.index);
  // Once removals exceeded the bounded tombstone cap, refuse reimporting older notes to prevent resurrection.
  if (priorIndex?.forgotten_overflow) return unchanged;
  const tombstones = new Set(priorIndex?.tombstones ?? []);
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
      if ((labelKey && (deleted.has(labelKey) || labels.has(labelKey))) || seenBefore.has(key) || tombstones.has(await memoryClaimId(statement))
        || (!present.has(plainKeyOf(statement)) && tombstones.has(await olderMemoryClaimId(statement)))) {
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
