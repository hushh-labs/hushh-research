/**
 * One unified long-term memory document (`one.memory.md.v2`).
 *
 * The whole long-term memory is ONE Markdown document stored in the existing
 * encrypted `one_memory.markdown` field. Logical wiki pages are delimited by
 * HTML-comment markers, so the app can show many pages while the agent and the
 * store see one source of truth:
 *
 *   <!-- PAGE: career-goals | folder: career | updated: 2026-12-18 | owner -->
 *   # Career goals
 *   ...
 *
 * Core pages (`memory`, `identity`, `soul`, `style`) are mandatory and always first.
 * `owner` marks a page the owner edited by hand; the LLM may add to it, but may
 * change or remove its text only on a verified owner request. This module is
 * pure (no I/O) so it can be tested and reused by the runtime, editor and UI.
 */

import { forgetRequest } from "./forget-request";

export const MEMORY_V2_SCHEMA = "one.memory.md.v2";
export const MEMORY_V2_MAX_CHARS = 96_000;
/** 30 pages, plus the `style` page that joined later, so a memory that was already full can still be saved. */
export const MEMORY_V2_MAX_PAGES = 31;
export const MEMORY_V2_CORE_PAGES = ["memory", "identity", "soul", "style"] as const;
export type MemoryV2CorePage = (typeof MEMORY_V2_CORE_PAGES)[number];
/** Fixed folder vocabulary so the LLM groups pages instead of inventing one folder per page. */
export const MEMORY_V2_FOLDERS = [
  "identity",
  "career",
  "education",
  "financial",
  "health",
  "projects",
  "relationships",
  "preferences",
  "lifestyle",
  "notes",
] as const;
export type MemoryV2Folder = (typeof MEMORY_V2_FOLDERS)[number];
export const MEMORY_V2_REVISION_LIMIT = 20;
/**
 * The page the memory writer keeps for the owner's Feed: interests, who and what
 * they follow, and what they asked to see less of. It repeats facts that live
 * on other pages, so dropping a line from it never loses a fact.
 */
export const MEMORY_V2_FEED_PAGE = "feed";
/** Bounded so version history never makes the encrypted domain unreasonably large. */
export const MEMORY_V2_REVISION_MAX_TOTAL_CHARS = 480_000;

export type MemoryV2Page = {
  slug: string;
  /** Folder for non-core pages; core pages carry none. */
  folder: MemoryV2Folder | null;
  /** YYYY-MM-DD, stamped by the app when the page body actually changes. */
  updated: string | null;
  owner: boolean;
  /** First `# ` heading text, or the slug. */
  title: string;
  /** Page content after the marker line (heading included), trimmed. */
  body: string;
};

export type MemoryV2Parse =
  | { ok: true; pages: MemoryV2Page[] }
  | { ok: false; error: string };

const MARKER_RE = /^<!--\s*PAGE:\s*(.+?)\s*-->\s*$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const CORE_TITLES: Record<MemoryV2CorePage, string> = {
  memory: "memory.md",
  identity: "identity.md",
  soul: "soul.md",
  style: "style.md",
};

export function isMemoryV2CorePage(slug: string): slug is MemoryV2CorePage {
  return (MEMORY_V2_CORE_PAGES as readonly string[]).includes(slug);
}

/**
 * True when the document is paged, even if damaged (any marker survives), so a
 * lost marker is repaired and never mistaken for an old document to replace.
 */
export function isMemoryV2Markdown(markdown: string | null | undefined): boolean {
  if (!markdown) return false;
  return /^<!--\s*PAGE:/m.test(markdown);
}

export function todayIso(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

const HARD_PRIVATE_FOLDERS_RANK = new Set<string>(["health", "financial", "relationships", "career", "identity"]);
function folderPrivacyRank(folder: MemoryV2Folder | null): number {
  if (!folder) return 0;
  if (HARD_PRIVATE_FOLDERS_RANK.has(folder)) return 2;
  if (folder === "notes") return 1;
  return 0;
}

/** Canonical cross-language 64-bit FNV-1a over UTF-8 bytes (matches Python backend & Core byte-for-byte). */
export function fnv1a64Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let h = 0xcbf29ce484222325n;
  for (const b of bytes) {
    h ^= BigInt(b);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
}

/** Canonical statement revision hash bound to (page slug, exact trimmed statement line). */
export function statementRevisionHash(slug: string, statement: string): string {
  return `s1:${fnv1a64Hex(`${slug.trim().toLowerCase()}\n${statement.trim()}`)}`;
}

/** Non-reversible tombstone identifier for a forgotten statement (never stores plaintext). */
export function memoryFactTombstoneId(statement: string): string {
  return `tmb:${fnv1a64Hex(`forget\n${normStatement(statement)}`)}`;
}

/** Deterministic 64-bit FNV-1a page content hash (retained for callers inspecting whole-page digests). */
export function pageContentHash(body: string): string {
  const normalized = cleanBody(body).replace(/\r\n?/g, "\n").trim();
  return fnv1a64Hex(normalized);
}

function normalizeFolder(value: string | undefined): MemoryV2Folder {
  const folder = (value ?? "").trim().toLowerCase();
  return (MEMORY_V2_FOLDERS as readonly string[]).includes(folder) ? (folder as MemoryV2Folder) : "notes";
}

function parseMarker(
  raw: string,
  strict = true,
  strictValues = false,
): Omit<MemoryV2Page, "title" | "body"> | null {
  const parts = raw.split("|").map((part) => part.trim()).filter(Boolean);
  const slug = (parts.shift() ?? "").toLowerCase();
  if (!SLUG_RE.test(slug)) return null;
  const isCore = isMemoryV2CorePage(slug);
  let folder: MemoryV2Folder | undefined;
  let updated: string | null = null;
  let owner = false;
  const seenKeys = new Set<string>();
  for (const part of parts) {
    if (part.toLowerCase() === "owner") {
      if (strict && seenKeys.has("owner")) return null;
      seenKeys.add("owner");
      owner = true;
      continue;
    }
    const match = /^([a-z]+)\s*:\s*(.+)$/i.exec(part);
    if (!match) {
      if (strict) return null;
      continue;
    }
    const key = match[1]!.toLowerCase();
    const value = match[2]!.trim();
    if (key === "folder") {
      const lowerVal = value.toLowerCase();
      const inAllowlist = (MEMORY_V2_FOLDERS as readonly string[]).includes(lowerVal);
      const safeSingleWord = /^[a-z]+$/.test(lowerVal);
      if (
        strict &&
        (isCore || seenKeys.has("folder") || (strictValues ? !inAllowlist : !safeSingleWord))
      ) {
        return null;
      }
      seenKeys.add("folder");
      const normalized = normalizeFolder(value);
      if (!isCore && (!folder || folderPrivacyRank(normalized) > folderPrivacyRank(folder))) {
        folder = normalized;
      }
    } else if (key === "updated") {
      if (strict && (seenKeys.has("updated") || !DATE_RE.test(value))) return null;
      seenKeys.add("updated");
      if (DATE_RE.test(value)) updated = value;
    } else if (strict) {
      // Unrecognized marker metadata (e.g. `note: ...`) fails closed in strict parsing.
      return null;
    }
  }
  return {
    slug,
    folder: isCore ? null : (folder ?? "notes"),
    updated,
    owner,
  };
}

function titleOf(slug: string, body: string): string {
  const heading = /^#\s+(.+?)\s*$/m.exec(body);
  if (heading) return heading[1]!.slice(0, 120);
  return isMemoryV2CorePage(slug) ? CORE_TITLES[slug] : slug;
}

/**
 * Split a v2 document into pages. A marker line always starts a page, even after
 * an unclosed code fence, so one bad page can never swallow the pages after it.
 */
export function parseMemoryV2(
  markdown: string,
  options?: { strictValues?: boolean },
): MemoryV2Parse {
  const strictValues = options?.strictValues ?? false;
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const pages: MemoryV2Page[] = [];
  let current: { meta: Omit<MemoryV2Page, "title" | "body">; lines: string[] } | null = null;
  const seen = new Set<string>();
  const flush = () => {
    if (!current) return;
    const body = current.lines.join("\n").trim();
    pages.push({ ...current.meta, title: titleOf(current.meta.slug, body), body });
  };
  for (const line of lines) {
    const match = MARKER_RE.exec(line);
    if (match) {
      const meta = parseMarker(match[1]!, true, strictValues);
      if (!meta) return { ok: false, error: `Invalid page marker: ${line.slice(0, 80)}` };
      if (seen.has(meta.slug)) return { ok: false, error: `Duplicate page: ${meta.slug}` };
      seen.add(meta.slug);
      flush();
      current = { meta, lines: [] };
      continue;
    }
    if (!current) {
      if (line.trim()) return { ok: false, error: "Text appears before the first page marker." };
      continue;
    }
    current.lines.push(line);
  }
  flush();
  if (!pages.length) return { ok: false, error: "No pages found." };
  return { ok: true, pages };
}

/** Page text can never contain a marker line or leave a code fence open. */
function cleanBody(body: string): string {
  const lines = body.replace(/\r\n?/g, "\n").split("\n").filter((line) => !/^<!--\s*PAGE:/.test(line));
  let fence: { marker: string; size: number } | null = null;
  for (const line of lines) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!delimiter) continue;
    const marker = delimiter[1]![0]!;
    if (!fence) fence = { marker, size: delimiter[1]!.length };
    else if (marker === fence.marker && delimiter[1]!.length >= fence.size && !delimiter[2]!.trim()) fence = null;
  }
  if (fence) lines.push(fence.marker.repeat(fence.size));
  return lines.join("\n").trim();
}

function hasEveryCorePage(pages: readonly MemoryV2Page[]): boolean {
  return MEMORY_V2_CORE_PAGES.every((slug) => pages.some((page) => page.slug === slug));
}

/**
 * Make any text a valid v2 document without dropping a word of it. Text with no
 * page goes to `memory`, duplicate pages are joined, missing core pages come
 * back empty. Deterministic, so a compare-and-swap of a repaired read is stable.
 */
export function repairMemoryV2(markdown: string): string {
  const parsed = parseMemoryV2(markdown);
  if (parsed.ok && hasEveryCorePage(parsed.pages)) return markdown;
  const order: string[] = [];
  const found = new Map<string, { meta: Omit<MemoryV2Page, "title" | "body">; parts: string[] }>();
  const open = (meta: Omit<MemoryV2Page, "title" | "body">) => {
    const existing = found.get(meta.slug);
    const entry = existing ?? { meta, parts: [] };
    if (existing) {
      // Preserve strictest privacy classification across duplicate markers (e.g. projects + health -> health).
      const stricterFolder =
        folderPrivacyRank(meta.folder) > folderPrivacyRank(existing.meta.folder)
          ? meta.folder
          : existing.meta.folder;
      existing.meta = { ...existing.meta, folder: stricterFolder, owner: existing.meta.owner || meta.owner };
    } else { found.set(meta.slug, entry); order.push(meta.slug); }
    entry.parts.push("");
    return entry;
  };
  let target: ReturnType<typeof open> | null = null;
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const match = MARKER_RE.exec(line);
    const meta = match ? parseMarker(match[1]!, false) : null;
    if (meta) { target = open(meta); continue; }
    if (/^<!--\s*PAGE:/.test(line)) continue; // An unreadable marker: keep its text on the current page.
    if (!target && !line.trim()) continue;
    target ??= open({ slug: "memory", folder: null, updated: null, owner: false });
    target.parts[target.parts.length - 1] += `${line}\n`;
  }
  const empty = corePages();
  const pages = order.map((slug) => {
    const { meta, parts } = found.get(slug)!;
    const body = cleanBody(parts.map((part) => part.trim()).filter(Boolean).join("\n\n"));
    return { ...meta, body, title: titleOf(slug, body) };
  });
  for (const core of empty) if (!found.has(core.slug)) pages.push(core);
  return serializeMemoryV2(pages);
}

function markerFor(page: MemoryV2Page): string {
  const parts = [page.slug];
  if (!isMemoryV2CorePage(page.slug)) parts.push(`folder: ${page.folder ?? "notes"}`);
  if (page.updated) parts.push(`updated: ${page.updated}`);
  if (page.owner) parts.push("owner");
  return `<!-- PAGE: ${parts.join(" | ")} -->`;
}

/** Core pages first (fixed order), then the rest in their existing order. */
export function serializeMemoryV2(pages: readonly MemoryV2Page[]): string {
  const core = MEMORY_V2_CORE_PAGES.map((slug) => pages.find((page) => page.slug === slug)).filter(
    (page): page is MemoryV2Page => Boolean(page),
  );
  const rest = pages.filter((page) => !isMemoryV2CorePage(page.slug));
  return `${[...core, ...rest].map((page) => `${markerFor(page)}\n${cleanBody(page.body)}`).join("\n\n")}\n`;
}

function corePages(): MemoryV2Page[] {
  const bodies: Record<MemoryV2CorePage, string> = {
    memory: "# memory.md\n\n## Facts\n\n## Preferences\n\n## Commitments",
    identity: "# identity.md\n\n## Owner Profile\n\n## Context & Work\n\n## Current Goals",
    soul: "# soul.md\n\n## Persona\n\n## Operating Principles",
    style: "# style.md\n\n## Voice & Pacing\n\n## Formatting & Punctuation",
  };
  return MEMORY_V2_CORE_PAGES.map((slug) => ({
    slug, folder: null, updated: null, owner: false, title: CORE_TITLES[slug], body: bodies[slug],
  }));
}

/** The fresh-start document: the mandatory core pages, headings only. Undated, so it is stable. */
export function emptyMemoryV2(): string {
  return serializeMemoryV2(corePages());
}

/** True while no page holds anything beyond headings. */
export function isMemoryV2Blank(markdown: string): boolean {
  return !markdown.split("\n").some((line) => line.trim() && !/^#{1,6}\s/.test(line) && !MARKER_RE.test(line));
}

/** False for a page that holds nothing but headings. */
export const memoryV2PageHasText = (body: string) => body.split("\n").some((line) => line.trim() && !HEADING_RE.test(line));
const STYLE_MARKER_RE = /^<!--\s*PAGE:\s*style\s*(?:\||-->)/im;
/** False for a document saved before `style.md` became one of its pages. */
export function hasStylePageV2(markdown: string): boolean {
  return STYLE_MARKER_RE.test(markdown);
}

/** The key of a "- Label: value" line, or null. */
const labelOf = (line: string) => /^\s*[-*+]\s+([^:]{1,64}):\s*\S/.exec(line)?.[1]?.trim().toLowerCase() ?? null;

/**
 * Give a document saved before `style.md` existed its style page: the owner's
 * earlier saved style, with the writing lines that had moved to `soul` since.
 * Those are newer, so they win over the same label in the earlier text, and they
 * leave `soul` unless the owner wrote that page by hand. Runs only while the page
 * is missing, and is deterministic, so a compare-and-swap of the read is stable.
 */
export function withStylePageV2(markdown: string, savedStyle: string): string {
  const repaired = repairMemoryV2(markdown);
  if (hasStylePageV2(markdown)) return repaired;
  const parsed = parseMemoryV2(repaired);
  if (!parsed.ok) return repaired;
  const soul = parsed.pages.find((page) => page.slug === "soul")!;
  const lines = soul.body.split("\n");
  const from = lines.findIndex((line) => /^##\s+Voice & Style\s*$/i.test(line));
  const next = lines.findIndex((line, index) => index > from && /^#{1,2}\s/.test(line));
  const section = from < 0 ? [] : lines.slice(from + 1, next < 0 ? lines.length : next);
  const writing = section.filter((line) => line.trim() && labelOf(line) !== "agent name");
  const saved = cleanBody(savedStyle);
  let body = memoryV2PageHasText(saved) ? saved : corePages().find((page) => page.slug === "style")!.body;
  const added: MemoryLine[] = [];
  for (const line of writing) {
    const label = labelOf(line);
    const same = body.split("\n");
    const at = label ? same.findIndex((entry) => labelOf(entry) === label) : -1;
    if (at >= 0) { same[at] = line; body = same.join("\n"); }
    else if (!soul.owner && !same.includes(line)) added.push({ heading: "## Voice & Pacing", text: line });
  }
  body = insertMemoryV2Lines(body, added);
  if (!memoryV2PageHasText(body)) return repaired;
  const kept = section.filter((line) => labelOf(line) === "agent name");
  const soulBody = soul.owner || !writing.length ? soul.body
    : cleanBody([...lines.slice(0, from), ...(kept.length ? [lines[from]!, "", ...kept, ""] : []),
        ...(next < 0 ? [] : lines.slice(next))].join("\n"));
  const document = serializeMemoryV2(parsed.pages.map((page) =>
    page.slug === "style" ? { ...page, body } : page.slug === "soul" ? { ...page, body: soulBody } : page));
  // The earlier text stays stored in its own field, so nothing is lost when it does not fit here.
  return document.length > MEMORY_V2_MAX_CHARS ? repaired : document;
}

/** Date every page whose text differs from the previous document. */
export function stampMemoryV2(previous: string, next: string, now: Date = new Date()): string {
  const after = parseMemoryV2(next);
  if (!after.ok) return next;
  const before = parseMemoryV2(previous);
  const bodies = new Map((before.ok ? before.pages : []).map((page) => [page.slug, page.body]));
  return serializeMemoryV2(after.pages.map((page) =>
    bodies.get(page.slug) === page.body ? page : { ...page, updated: todayIso(now) }));
}

/** Replace one page's body (owner edit) and mark it owner-authored. Creates the page when missing. */
export function spliceMemoryV2Page(
  markdown: string,
  slug: string,
  body: string,
  options: { owner?: boolean; folder?: MemoryV2Folder; now?: Date } = {},
): string {
  const base = isMemoryV2Markdown(markdown) ? repairMemoryV2(markdown) : emptyMemoryV2();
  const parsed = parseMemoryV2(base);
  if (!parsed.ok) throw new Error(parsed.error);
  const nextBody = cleanBody(body);
  const updated = todayIso(options.now);
  const pages = parsed.pages.map((page) =>
    page.slug === slug
      ? {
          ...page,
          body: nextBody,
          title: titleOf(slug, nextBody),
          owner: options.owner ?? true,
          updated: page.body.trim() === nextBody ? page.updated : updated,
        }
      : page,
  );
  if (!pages.some((page) => page.slug === slug)) {
    pages.push({
      slug,
      folder: isMemoryV2CorePage(slug) ? null : (options.folder ?? "notes"),
      updated,
      owner: options.owner ?? true,
      title: titleOf(slug, nextBody),
      body: nextBody,
    });
  }
  return serializeMemoryV2(pages);
}

/** Drop one non-core page (the owner emptied it in the editor). Core pages always stay. */
export function removeMemoryV2Page(markdown: string, slug: string): string {
  const parsed = parseMemoryV2(repairMemoryV2(markdown));
  if (!parsed.ok) throw new Error(parsed.error);
  return serializeMemoryV2(parsed.pages.filter((page) => page.slug !== slug || isMemoryV2CorePage(slug)));
}

export function readMemoryV2Page(markdown: string, slug: string): MemoryV2Page | null {
  if (!isMemoryV2Markdown(markdown)) return null;
  const parsed = parseMemoryV2(markdown);
  return parsed.ok ? (parsed.pages.find((page) => page.slug === slug) ?? null) : null;
}

/** feed: the app asks for the `feed` page alone, rebuilt from what memory already holds. */
export type MemoryV2UpdateMode = "chat" | "edit" | "import" | "feed";

/** The model's claim that the owner asked for a change, with the owner's own words as proof. */
export type MemoryV2OwnerRequest = {
  page: string;
  action: "correct" | "remove";
  quote: string;
  /** Optional exact old statements being removed or replaced (enforced when supplied). */
  targets?: readonly string[];
};

export type MemoryV2PendingConflict = {
  id: string;
  ownerUserId?: string;
  page: string;
  existing: string;
  proposed: string;
  baseRevisionHash: string;
  baseUpdated: string | null;
  question: string;
};

export type MemoryV2Validation =
  /** `removalPages`: where the owner's own words were quoted as asking for a removal. */
  | {
      ok: true;
      markdown: string;
      changedPages: string[];
      restoredPages: string[];
      removalPages: string[];
      pendingConflicts?: MemoryV2PendingConflict[];
      /** Number of valid Pending confirmation questions left out past the 24-question cap (never applied to active memory). */
      pendingOverflowCount?: number;
    }
  | { ok: false; reason: string };

const words = (text: string) =>
  text.normalize("NFKC").toLocaleLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();

const normApostrophes = (text: string) =>
  text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, " ")
    .replace(/\u2026/g, " ");

/** True only for actual non-Latin alphabetic letters (never emoji or curly punctuation like `🙂` / `’` / `—` / `…`). */
const hasNonLatinLetters = (text: string): boolean =>
  /[\p{L}]/u.test(text.replace(/[\u0000-\u024F]/g, ""));

const STMT_WORD_RE = /[\p{L}\p{M}\p{N}]/u;
const STMT_DIGIT_RE = /\p{Nd}/u;
function statementSignOf(char: string, before: string, after: string, onlyStar: boolean): string {
  if (/[\p{Pd}\u2212]/u.test(char)) return (STMT_WORD_RE.test(before) ? !STMT_WORD_RE.test(after) : STMT_DIGIT_RE.test(after)) ? " - " : " ";
  if (/[%\u2030]/.test(char) || (/[\p{Sc}\p{Sm}\p{So}]/u.test(char) && !/[|~]/.test(char))) return ` ${char} `;
  if (char === "#" && (STMT_WORD_RE.test(before) || STMT_WORD_RE.test(after))) return " # ";
  if (char === "*" && onlyStar && STMT_WORD_RE.test(before)) return " * ";
  if (/[.,:/']/.test(char) && STMT_DIGIT_RE.test(before) && STMT_DIGIT_RE.test(after)) return char;
  return " ";
}

/** Symbol-preserving canonical statement key (exact parity with `memory-v3.ts:factKeyOf`, so `Uses C` != `Uses C++`). */
const normStatement = (line: string): string => {
  const stripped = normApostrophes(line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, "")).trim();
  if (!words(stripped)) return "";
  const chars = [...stripped.normalize("NFKC").toLowerCase()];
  const onlyStar = chars.filter((char) => char === "*").length === 1;
  return chars
    .map((char, at) => (STMT_WORD_RE.test(char) ? char : statementSignOf(char, chars[at - 1] ?? " ", chars[at + 1] ?? " ", onlyStar)))
    .join("")
    .trim()
    .replace(/\s+/g, " ");
};

const EXPLICIT_DELETE_INTENT_RE =
  /\b(?:forget|delete|remove|erase|wipe|purge|(?:do\s+not|don(?:'|\s)?t)\s+(?:remember|keep|retain|preserve)|(?:no\s+longer|don(?:'|\s)?t|do\s+not)\s+need\s+to\s+keep|drop(?:\s+[\w'-]+){0,3}\s+(?:fact|facts|note|notes|memory|memories|preference|preferences|page|pages|detail|details)|clear(?:\s+[\w'-]+){0,4}\s+(?:memory|memories|page|pages|fact|facts|note|notes|preference|preferences|profile|history|detail|details|everything|from\s+(?:my\s+|your\s+)?(?:memory|memories|profile|wiki|notes)))\b/i;

const NEGATED_DELETE_RE =
  /\b(?:do\s+not|don(?:'|\s)?t|never|not\s+to)\s+(?:ever\s+)?(?:delete|remove|forget|erase|wipe|purge|drop|clear)\b/gi;

const KEEP_ONLY_RE =
  /^\s*(?:please\s+)?(?:keep|preserve|retain|don(?:'|\s)?t\s+touch|do\s+not\s+touch)\b/i;

// Global clear-all ONLY when the owner explicitly names unscoped everything or memory as a whole
// (never bare "delete all", never "delete all trips", never "forget everything about trips").
const CLEAR_ALL_MEMORY_RE =
  /\b(?:forget|delete|remove|erase|wipe|purge|clear)\s+(?:everything(?=$|[.!?,;]|\s+(?:about\s+me|(?:in|from)\s+(?:my|your)\s+memory|you\s+know\s+about\s+me)\b)|my\s+(?:entire|whole|full)\s+memory|all\s+(?:of\s+)?(?:my\s+|the\s+)?(?:saved\s+)?(?:memory|memories|profile|wiki)|all\s+(?:facts|notes|pages|details|data|information)\s+(?:about\s+me|(?:in|from)\s+(?:my\s+|your\s+)?memory))\b/i;

const CORRECTION_INTENT_RE =
  /\b(?:instead|actually|changed|moved|now|not|anymore|no\s+longer|update|correct|replace|change|edit|fix|rename|switch|swap|rewrite|shorten|trim)\b/i;

const PURE_ADDITION_RE =
  /^\s*(?:please\s+)?(?:add|save|remember|note|record|put|include|append)\b/i;

const EXPLICIT_REPLACEMENT_IN_ADD_RE =
  /\b(?:instead\s+of|rather\s+than|replace|not\s+(?:anymore|longer)|no\s+longer|forget|delete|remove|drop|erase)\b/i;

const REMOVAL_STOP_PHRASE_RE =
  /\b(?:no\s+longer|not\s+anymore|anymore|stop\s+remembering|don(?:'|\s)?t\s+[a-z]+\b.*?\banymore)\b/i;

const stemToken = (token: string): string => {
  if (token.length <= 3) return token;
  if (token.endsWith("ies") && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith("es") && token.length > 4 && /(?:s|x|z|ch|sh)es$/.test(token)) return token.slice(0, -2);
  if (token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
};

const DELETE_STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "from", "with", "about", "into", "onto",
  "your", "have", "has", "had", "was", "were", "are", "not", "but", "all", "any",
  "can", "will", "just", "now", "please", "want", "need", "should", "would", "could",
  "delete", "remove", "erase", "forget", "clear", "wipe", "purge", "drop",
  "memory", "memories", "fact", "facts", "note", "notes", "page", "pages",
  "detail", "details", "profile", "record", "records", "saved", "stored", "know",
  "change", "update", "edit", "replace", "instead", "anymore", "keep", "preserve",
]);

export const meaningfulTokens = (text: string) =>
  tokensOf(text).filter((word) => word.length > 2 && !DELETE_STOPWORDS.has(word)).map(stemToken);

function stripNegatedDeletes(text: string): string {
  return normApostrophes(text).replace(NEGATED_DELETE_RE, " ");
}

function quoteIsNegatedInSources(quote: string, sources: readonly string[]): boolean {
  let matchedAny = false;
  for (const rawSource of sources) {
    const source = normApostrophes(rawSource);
    let from = 0;
    while (true) {
      const idx = source.indexOf(` ${quote} `, from);
      if (idx < 0) break;
      matchedAny = true;
      const prefix = source.slice(Math.max(0, idx - 24), idx + 1);
      const window = `${prefix}${quote}`;
      NEGATED_DELETE_RE.lastIndex = 0;
      if (!NEGATED_DELETE_RE.test(window)) return false;
      from = idx + 1;
    }
  }
  return matchedAny;
}

export function hasExplicitMemoryDeleteIntent(ownerText: readonly string[]): boolean {
  return ownerText.some((text) => {
    const normalized = normApostrophes(text);
    const affirmative = stripNegatedDeletes(normalized);
    return EXPLICIT_DELETE_INTENT_RE.test(affirmative) || forgetRequest(normalized) !== null;
  });
}

const NEGATED_KEEP_RE =
  /\b(?:do\s+not|don(?:'|\s)?t|never|no\s+longer\s+need(?:s)?\s+to|don(?:'|\s)?t\s+need\s+to|do\s+not\s+need\s+to|stop\s+having\s+to)\s+(?:ever\s+)?(?:keep|retain|preserve)\b/gi;

const KEEP_CLAUSE_RE =
  /\b(?:keep|preserve|retain|leave\s+alone|(?:do\s+not|don(?:'|\s)?t|never|not\s+to)\s+(?:ever\s+)?(?:delete|remove|forget|erase|wipe|purge|drop|clear|touch|change|edit))\s+(?:all\s+|my\s+|the\s+)?([a-z0-9][a-z0-9\s-]{1,40})/gi;

const AFFIRMATIVE_DELETE_CLAUSE_RE =
  /\b(?:forget|remove|delete|erase|wipe|purge|clear|drop|stop\s+remembering|(?:do\s+not|don(?:'|\s)?t)\s+(?:remember|keep|retain|preserve)|(?:no\s+longer|don(?:'|\s)?t|do\s+not)\s+need\s+to\s+keep)\s+(?:anything\s+about\s+)?(?:all\s+|my\s+|the\s+)?([a-z0-9][a-z0-9\s-]{1,40})/gi;

function isTokenSetProtectedByKeepClause(
  ownerText: readonly string[],
  targetWords: ReadonlySet<string>,
): boolean {
  if (!targetWords.size) return false;
  let protectedHit = false;
  let affirmedHit = false;
  for (const rawInput of ownerText) {
    const raw = normApostrophes(rawInput);
    const forKeep = raw.replace(NEGATED_KEEP_RE, " ");
    KEEP_CLAUSE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = KEEP_CLAUSE_RE.exec(forKeep)) !== null) {
      const clause = (m[1] ?? "").split(/[,;.]|\b(?:and|but)\b/i)[0] ?? "";
      if (meaningfulTokens(clause).some((tok) => targetWords.has(tok))) protectedHit = true;
    }
    const stripped = stripNegatedDeletes(raw);
    AFFIRMATIVE_DELETE_CLAUSE_RE.lastIndex = 0;
    while ((m = AFFIRMATIVE_DELETE_CLAUSE_RE.exec(stripped)) !== null) {
      const clause = (m[1] ?? "").split(/[,;.]|\b(?:keep|preserve|retain|but)\b/i)[0] ?? "";
      if (meaningfulTokens(clause).some((tok) => targetWords.has(tok))) affirmedHit = true;
    }
  }
  return protectedHit && !affirmedHit;
}

function isProtectedByKeepClause(
  ownerText: readonly string[],
  page: MemoryV2Page,
  lines: readonly MemoryLine[] = [],
): boolean {
  // Check per-line keep protection first so "Delete chess from hobbies, keep pottery"
  // STILL protects "- Makes pottery" even though "chess" and "hobbies" were affirmatively targeted!
  for (const line of lines) {
    const lineWords = new Set(meaningfulTokens(line.text));
    if (isTokenSetProtectedByKeepClause(ownerText, lineWords)) return true;
  }
  const pageWords = new Set([
    ...meaningfulTokens(page.slug.replace(/-/g, " ")),
    ...meaningfulTokens(page.title),
  ]);
  if (isTokenSetProtectedByKeepClause(ownerText, pageWords)) return true;
  const combinedWords = new Set([
    ...pageWords,
    ...lines.flatMap(({ text }) => meaningfulTokens(text)),
  ]);
  return isTokenSetProtectedByKeepClause(ownerText, combinedWords);
}

function rawPageLocatorTokens(page: MemoryV2Page): Set<string> {
  const raw = [
    ...tokensOf(page.slug.replace(/-/g, " ")),
    ...tokensOf(page.title),
  ].filter((word) => word.length > 2 && !DELETE_STOPWORDS.has(word));
  return new Set([...raw, ...raw.map(stemToken)]);
}

function isPageNameScopedAsItemLocator(ownerText: readonly string[], page: MemoryV2Page): boolean {
  const pageTokens = rawPageLocatorTokens(page);
  if (!pageTokens.size) return false;
  const escaped = [...pageTokens].map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const locatorRe = new RegExp(
    `\\b(?:forget|delete|remove|erase|drop|clear)\\s+(?!all\\b|everything\\b|my\\s+(?:entire|whole|full)\\b)[^,.;?!]{1,60}?\\s+(?:from|on|in|under|inside)\\s+(?:my\\s+|the\\s+)?(?:${escaped})\\b`,
    "i",
  );
  return ownerText.some((raw) => locatorRe.test(stripKeepClauses(raw)));
}

function stripKeepClauses(text: string): string {
  const noNeg = stripNegatedDeletes(text).replace(NEGATED_KEEP_RE, " forget ");
  KEEP_CLAUSE_RE.lastIndex = 0;
  return noNeg.replace(KEEP_CLAUSE_RE, " ");
}

function statementsOf(body: string): MemoryLine[] {
  let heading: string | null = null;
  const items: MemoryLine[] = [];
  for (const line of body.split("\n")) {
    if (HEADING_RE.test(line)) {
      heading = line.trim();
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed || /^(?:<!--|```|~~~)/.test(trimmed)) continue;
    items.push({ heading, text: trimmed });
  }
  return items;
}

function ownerTargetsPageOrLines(
  ownerText: readonly string[],
  page: MemoryV2Page,
  removedLines: readonly MemoryLine[],
  addedLines: readonly MemoryLine[] = [],
): boolean {
  if (isProtectedByKeepClause(ownerText, page, removedLines)) return false;
  if (ownerText.some((text) => CLEAR_ALL_MEMORY_RE.test(stripKeepClauses(text)))) return true;
  const ownerTokens = new Set(ownerText.flatMap((t) => meaningfulTokens(stripKeepClauses(t))));
  if (!ownerTokens.size) return false;
  if (!removedLines.length) {
    return addedLines.some(({ text }) => meaningfulTokens(text).some((token) => ownerTokens.has(token)));
  }
  // Every destructive removal/replacement requires affirmative delete or correction intent
  // ("Add pottery" can NEVER authorize removing or replacing an existing line like "Plays chess").
  const hasDestructiveOrCorrectionIntent =
    hasExplicitMemoryDeleteIntent(ownerText) ||
    ownerText.some((t) => CORRECTION_INTENT_RE.test(stripKeepClauses(t)));
  if (!hasDestructiveOrCorrectionIntent) return false;

  const clauses = destructiveClausesOf(ownerText);
  const activeTexts = clauses.length > 0 ? clauses : ownerText;
  const pageTokens = new Set([
    ...meaningfulTokens(page.slug.replace(/-/g, " ")),
    ...meaningfulTokens(page.title),
  ]);
  const locatorScoped = isPageNameScopedAsItemLocator(ownerText, page);
  const scopedOwnerTokens = new Set(
    activeTexts
      .flatMap((t) => meaningfulTokens(stripKeepClauses(t)))
      .filter((tok) => !locatorScoped || !pageTokens.has(tok)),
  );
  // Check whether EVERY removed line is directly targeted by the owner's destructive clause words.
  const everyRemovedTargeted = removedLines.every(({ text }) => {
    const lineTokens = meaningfulTokens(text);
    return !lineTokens.length || lineTokens.some((token) => scopedOwnerTokens.has(token));
  });
  if (everyRemovedTargeted) return true;

  // Whole-page targeting applies ONLY when a destructive clause explicitly names the page as its object.
  return isWholePageRemovalAuthorized(ownerText, page);
}

const REMOVE_RESET_INTENT_RE = /\breset(?:\s+(?:your|my|the))?\s+(?:personality|soul|style|memory|profile|notes|page)\b/i;

function isPureAdditionRequest(quote: string): boolean {
  const normalized = normApostrophes(quote).trim();
  return PURE_ADDITION_RE.test(normalized) && !EXPLICIT_REPLACEMENT_IN_ADD_RE.test(normalized);
}

type VerifiedRequestSet = {
  actionsByPage: Map<string, Set<MemoryV2OwnerRequest["action"]>>;
  /** Exact normalized statements explicitly named in `targets` by verified requests for that page. */
  targetsByPage: Map<string, Set<string>>;
  /** Pages whose verified requests supplied explicit statement `targets` (unlisted lost statements fail closed). */
  hasExplicitTargets: Set<string>;
  /** Verified owner quotes per page (used to detect item-scoped locators like "Delete chess from hobbies"). */
  quotesByPage: Map<string, string[]>;
};

/** Keep only claims whose quote the owner really wrote, rejecting negated, keep-only, and pure-addition quotes. */
function verifiedRequests(
  requests: readonly MemoryV2OwnerRequest[],
  ownerText: readonly string[],
  mode: MemoryV2UpdateMode,
  prevBySlug?: ReadonlyMap<string, MemoryV2Page>,
): VerifiedRequestSet {
  const actionsByPage = new Map<string, Set<MemoryV2OwnerRequest["action"]>>();
  const targetsByPage = new Map<string, Set<string>>();
  const hasExplicitTargets = new Set<string>();
  const quotesByPage = new Map<string, string[]>();
  if (mode === "import") return { actionsByPage, targetsByPage, hasExplicitTargets, quotesByPage };
  const sources = ownerText.map((text) => ` ${words(normApostrophes(text))} `);
  const fullSources = new Set(ownerText.map((text) => words(normApostrophes(text))).filter(Boolean));
  const hasDeleteIntent = hasExplicitMemoryDeleteIntent(ownerText);
  const ownerTokens = new Set(ownerText.flatMap(meaningfulTokens));
  for (const request of requests) {
    const quote = words(normApostrophes(request.quote));
    const explicitTargetsEarly = (request.targets ?? []).map((t) => normStatement(t)).filter((t) => t.length > 0);
    const exactFullMessageCorrect =
      request.action === "correct" &&
      explicitTargetsEarly.length > 0 &&
      quote.length >= 2 &&
      fullSources.has(quote);
    if (quote.length < 4 && !exactFullMessageCorrect) continue;
    const exactMatch = exactFullMessageCorrect || sources.some((source) => source.includes(` ${quote} `));
    let paraphraseMatch = false;
    if (!exactMatch && (mode === "edit" || (request.action === "remove" && hasDeleteIntent))) {
      const quoteTokens = meaningfulTokens(request.quote);
      if (quoteTokens.length > 0) {
        const matched = quoteTokens.filter((token) => ownerTokens.has(token)).length;
        paraphraseMatch = matched / quoteTokens.length >= 0.6;
      }
    }
    if (!exactMatch && !paraphraseMatch) continue;
    const slug = request.page.trim().toLowerCase().replace(/\.md$/, "");
    if (KEEP_ONLY_RE.test(request.quote) && !hasExplicitMemoryDeleteIntent([request.quote])) {
      continue;
    }
    NEGATED_DELETE_RE.lastIndex = 0;
    if (NEGATED_DELETE_RE.test(request.quote) && !hasExplicitMemoryDeleteIntent([request.quote])) {
      continue;
    }
    // Pure additions ("Add pottery to hobbies") can NEVER authorize replacing or removing existing statements,
    // even if the model truncated the quote to "pottery to hobbies".
    const matchingOwnerTexts = ownerText.filter((raw) => {
      const normalized = ` ${words(normApostrophes(raw))} `;
      return normalized.includes(` ${quote} `);
    });
    if (
      isPureAdditionRequest(request.quote) ||
      (matchingOwnerTexts.length > 0 && matchingOwnerTexts.every(isPureAdditionRequest))
    ) {
      continue;
    }
    const before = prevBySlug?.get(slug);
    const explicitTargets = explicitTargetsEarly;
    // Reject cross-page misattribution ALWAYS (even when explicit `targets` are supplied):
    // e.g., quote "Delete trips" on page "hobbies" with targets ["Plays chess"] is NEVER valid.
    if (before && slug !== "memory" && prevBySlug) {
      const quoteToks = meaningfulTokens(stripKeepClauses(request.quote));
      const targetWords = new Set([
        ...meaningfulTokens(before.slug.replace(/-/g, " ")),
        ...meaningfulTokens(before.title),
        ...statementsOf(before.body).flatMap(({ text }) => meaningfulTokens(text)),
      ]);
      const isGlobalClear = ownerText.some((t) => CLEAR_ALL_MEMORY_RE.test(stripKeepClauses(t)));
      const nonLatin = hasNonLatinLetters(request.quote);
      if (!isGlobalClear && !nonLatin && quoteToks.length > 0 && !quoteToks.some((t) => targetWords.has(t))) {
        const otherPageWords = new Set<string>();
        for (const [otherSlug, otherPage] of prevBySlug) {
          if (otherSlug !== slug && !isMemoryV2CorePage(otherSlug)) {
            for (const tok of meaningfulTokens(otherSlug.replace(/-/g, " "))) otherPageWords.add(tok);
            for (const tok of meaningfulTokens(otherPage.title)) otherPageWords.add(tok);
            for (const st of statementsOf(otherPage.body)) {
              for (const tok of meaningfulTokens(st.text)) otherPageWords.add(tok);
            }
          }
        }
        if (quoteToks.some((t) => otherPageWords.has(t))) continue;
      }
    }
    if (before && explicitTargets.length === 0) {
      const pageWords = new Set([
        ...meaningfulTokens(before.slug.replace(/-/g, " ")),
        ...meaningfulTokens(before.title),
      ]);
      if (isTokenSetProtectedByKeepClause(ownerText, pageWords)) {
        continue;
      }
    }
    if (request.action === "remove") {
      if (exactMatch && quoteIsNegatedInSources(quote, sources)) continue;
      const quoteDeleteIntent =
        hasExplicitMemoryDeleteIntent([request.quote]) ||
        REMOVAL_STOP_PHRASE_RE.test(normApostrophes(request.quote)) ||
        REMOVE_RESET_INTENT_RE.test(request.quote) ||
        ownerText.some((text) => REMOVE_RESET_INTENT_RE.test(text));
      if (!quoteDeleteIntent && !hasDeleteIntent) continue;
    } else if (request.action === "correct" && mode === "chat") {
      if (exactMatch && quoteIsNegatedInSources(quote, sources)) continue;
      if (ownerText.every((text) => {
        NEGATED_DELETE_RE.lastIndex = 0;
        return (
          (KEEP_ONLY_RE.test(text) || NEGATED_DELETE_RE.test(text) || isPureAdditionRequest(text)) &&
          !hasExplicitMemoryDeleteIntent([text])
        );
      })) {
        continue;
      }
      if (before && explicitTargets.length === 0) {
        const quoteTokens = meaningfulTokens(stripKeepClauses(request.quote));
        const targetWords = new Set([
          ...meaningfulTokens(before.slug.replace(/-/g, " ")),
          ...meaningfulTokens(before.title),
          ...statementsOf(before.body).flatMap(({ text }) => meaningfulTokens(text)),
        ]);
        const hasTargetOverlap = quoteTokens.some((tok) => targetWords.has(tok));
        const hasAnyMeaningfulWords = quoteTokens.length > 0;
        const nonLatinScript = hasNonLatinLetters(request.quote);
        if (!nonLatinScript && (!hasAnyMeaningfulWords || !hasTargetOverlap)) {
          continue;
        }
      }
    }
    const actions = actionsByPage.get(slug) ?? new Set<MemoryV2OwnerRequest["action"]>();
    actions.add(request.action);
    actionsByPage.set(slug, actions);
    const quotes = quotesByPage.get(slug) ?? [];
    quotes.push(request.quote);
    quotesByPage.set(slug, quotes);
    if (explicitTargets.length > 0) {
      hasExplicitTargets.add(slug);
      const tset = targetsByPage.get(slug) ?? new Set<string>();
      for (const target of explicitTargets) {
        if (!isTokenSetProtectedByKeepClause(ownerText, new Set(meaningfulTokens(target)))) {
          tset.add(target);
        }
      }
      targetsByPage.set(slug, tset);
    }
  }
  return { actionsByPage, targetsByPage, hasExplicitTargets, quotesByPage };
}

/** Every line of the first text is still there, in order; new lines may sit between them. */
export function onlyAddsTo(before: string, after: string): boolean {
  const kept = after.split("\n").map((line) => line.trim());
  let from = 0;
  return before.split("\n").map((line) => line.trim()).filter(Boolean).every((line) => {
    const at = kept.indexOf(line, from);
    if (at < 0) return false;
    from = at + 1;
    return true;
  });
}

type MemoryLine = { heading: string | null; text: string };
const HEADING_RE = /^#{1,6}\s/;
const tokensOf = (text: string) => [...new Set(words(text).split(" ").filter(Boolean))];

/** The bullets of a page with the heading each sits under. */
function bulletsOf(body: string): MemoryLine[] {
  let heading: string | null = null;
  const bullets: MemoryLine[] = [];
  for (const line of body.split("\n")) {
    if (HEADING_RE.test(line)) heading = line.trim();
    else if (/^\s*[-*+]\s+\S/.test(line)) bullets.push({ heading, text: line.trim() });
  }
  return bullets;
}

/** The largest share of one line's words that a single other line still carries. */
function coverage(line: string, others: readonly string[][]): number {
  const own = tokensOf(line);
  if (!own.length) return 1;
  return Math.max(0, ...others.map((other) => own.filter((word) => other.includes(word)).length / own.length));
}

/** Add lines at the end of the section they came from, or at the end of the page. */
export function insertMemoryV2Lines(body: string, additions: readonly MemoryLine[]): string {
  const lines = body.split("\n");
  for (const { heading, text } of additions) {
    const at = heading === null ? -1 : lines.findIndex((line) => line.trim() === heading);
    let end = lines.length;
    if (at >= 0) {
      const next = lines.findIndex((line, index) => index > at && HEADING_RE.test(line));
      if (next >= 0) end = next;
    }
    while (end > 0 && !lines[end - 1]!.trim()) end -= 1;
    lines.splice(end, 0, ...(end > 0 && HEADING_RE.test(lines[end - 1]!) ? ["", text] : [text]));
  }
  return cleanBody(lines.join("\n"));
}

/**
 * New facts the model put on a hand-edited page whose own text it also changed
 * without being asked. A reworded copy of the owner's line is not a new fact,
 * unless it carries something the owner has just said.
 */
function newFactsFor(before: string, after: string, ownerText: readonly string[]): MemoryLine[] {
  const kept = new Set(before.split("\n").map((line) => line.trim()));
  const proposed = new Set(after.split("\n").map((line) => line.trim()));
  const replaced = bulletsOf(before).filter(({ text }) => !proposed.has(text)).map(({ text }) => tokensOf(text));
  const known = new Set(tokensOf(before));
  const said = new Set(ownerText.flatMap(tokensOf));
  return bulletsOf(after).filter(({ text }) => !kept.has(text) &&
    (coverage(text, replaced) < 0.6 || tokensOf(text).some((word) => word.length > 2 && said.has(word) && !known.has(word))));
}

/** Up to this many facts may be tidied away in one save without a request. */
const UNASKED_FACT_LOSS_LIMIT = 3;

/** Facts that vanished from the whole document although the owner never spoke about them. */
function lostFacts(before: readonly MemoryV2Page[], after: readonly MemoryV2Page[], ownerText: readonly string[],
  asked: ReadonlyMap<string, unknown>, hasDeleteIntent = false): Map<string, MemoryLine[]> {
  if (hasDeleteIntent && ownerText.some((text) => CLEAR_ALL_MEMORY_RE.test(stripKeepClauses(text)))) {
    return new Map();
  }
  const remaining = after.flatMap((page) => page.body.split("\n")).map(tokensOf);
  const said = new Set(
    hasDeleteIntent
      ? ownerText.flatMap((t) => meaningfulTokens(stripKeepClauses(t)))
      : ownerText.flatMap(tokensOf).filter((word) => word.length > 3),
  );
  const lost = new Map<string, MemoryLine[]>();
  for (const page of before) {
    if (asked.has(page.slug) || page.slug === MEMORY_V2_FEED_PAGE) continue;
    if (hasDeleteIntent && !isMemoryV2CorePage(page.slug)) {
      const pageTokens = [...meaningfulTokens(page.slug.replace(/-/g, " ")), ...meaningfulTokens(page.title)];
      if (
        pageTokens.some((word) => said.has(word)) &&
        !isPageNameScopedAsItemLocator(ownerText, page) &&
        !isTokenSetProtectedByKeepClause(ownerText, new Set(pageTokens))
      ) {
        continue;
      }
    }
    const lines = bulletsOf(page.body).filter(({ text }) => {
      if (coverage(text, remaining) >= 0.5) return false;
      const lineWords = hasDeleteIntent ? meaningfulTokens(text) : tokensOf(text);
      if (hasDeleteIntent && isTokenSetProtectedByKeepClause(ownerText, new Set(lineWords))) return true;
      return !lineWords.some((word) => said.has(word));
    });
    if (lines.length) lost.set(page.slug, lines);
  }
  return lost;
}

function explicitFoldersOf(markdown: string): Map<string, MemoryV2Folder> {
  const found = new Map<string, MemoryV2Folder>();
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const match = MARKER_RE.exec(line);
    if (!match) continue;
    const parts = match[1]!.split("|").map((part) => part.trim()).filter(Boolean);
    const slug = (parts.shift() ?? "").toLowerCase();
    if (!SLUG_RE.test(slug) || isMemoryV2CorePage(slug)) continue;
    for (const part of parts) {
      const kv = /^folder\s*:\s*(.+)$/i.exec(part);
      if (!kv) continue;
      const folder = kv[1]!.trim().toLowerCase();
      if ((MEMORY_V2_FOLDERS as readonly string[]).includes(folder)) {
        found.set(slug, folder as MemoryV2Folder);
      }
    }
  }
  return found;
}

const HYPERNYM_ALLOWLIST = new Set<string>([
  "job", "work", "employer", "career", "role", "flower", "address", "city", "home",
  "location", "game", "hobby", "sport", "food", "meat", "diet", "gym", "pet", "car", "age", "birthday", "name",
]);
const DISJOINT_TOPIC_WORDS = new Set<string>([
  "trip", "travel", "flight", "vacation", "recipe", "cooking", "gardening", "podcast",
  "book", "movie", "music", "finance", "health", "medical", "project", "shopping",
]);
const GENERIC_PAIR_VERBS = new Set<string>([
  "speak", "play", "like", "love", "enjoy", "use", "own", "has", "have", "make", "take",
  "see", "go", "read", "watch", "buy", "sell", "want", "need", "know", "think", "feel",
  "keep", "hold", "drive", "train",
]);
const STATE_TRANSITION_PAIRS: readonly [RegExp, RegExp][] = [
  [/\b(?:broke\s+up|split\s+up|divorced|separated)\b/i, /\b(?:single|unmarried|divorced|separated|no\s+longer\s+dating)\b/i],
];
// Strictly single-valued direct slots ONLY (no birthplace/born, no speculative car-sale/diet/relationship).
const UPDATE_FACET_GROUPS: readonly ReadonlySet<string>[] = [
  new Set(["live", "living", "moved", "moving", "resident", "residence", "city", "town", "apartment", "home", "address", "relocation", "relocated"]),
  new Set(["work", "working", "job", "employer", "company", "role", "title", "employed", "career"]),
  new Set(["age", "aged", "year", "turned"]),
];
// Pending-only conflict slots: NEVER auto-replace, ONLY detect contradictory side-by-side appends.
const PENDING_CONFLICT_ONLY_GROUPS: readonly ReadonlySet<string>[] = [
  new Set(["vegetarian", "vegan", "pescatarian", "chicken", "meat", "beef", "pork", "carnivore", "diet"]),
  new Set(["dating", "single", "married", "divorced", "spouse", "partner", "boyfriend", "girlfriend"]),
];

function facetsOf(text: string): Set<number> {
  const toks = groundingTokens(text);
  const out = new Set<number>();
  for (let i = 0; i < UPDATE_FACET_GROUPS.length; i++) {
    for (const tok of toks) {
      if (UPDATE_FACET_GROUPS[i]!.has(tok)) {
        out.add(i);
        break;
      }
    }
  }
  return out;
}

function appendConflictFacetsOf(text: string): Set<number> {
  const toks = groundingTokens(text);
  const out = facetsOf(text);
  for (let i = 0; i < PENDING_CONFLICT_ONLY_GROUPS.length; i++) {
    for (const tok of toks) {
      if (PENDING_CONFLICT_ONLY_GROUPS[i]!.has(tok)) {
        out.add(UPDATE_FACET_GROUPS.length + i);
        break;
      }
    }
  }
  return out;
}

function groundingTokens(text: string): Set<string> {
  const out = new Set<string>(meaningfulTokens(text));
  for (const m of text.toLowerCase().matchAll(/\b\d+\b/g)) out.add(m[0]);
  for (const m of text.toLowerCase().matchAll(/[\p{L}]{3,}/gu)) {
    const tok = m[0];
    if (!DELETE_STOPWORDS.has(tok)) {
      out.add(stemToken(tok));
    }
  }
  return out;
}

function groundedDistinctAdditions(scopeTexts: readonly string[], addedLines: readonly MemoryLine[]): MemoryLine[] {
  // Script NEVER counts as evidence: a new line is grounded ONLY by shared words or numbers
  // after normalising curly quotes, dashes, ellipsis and emoji away (or explicit state transition).
  const combinedOwner = scopeTexts.map(normApostrophes).join(" ");
  const cleanedOwner = scopeTexts.map((t) => stripKeepClauses(normApostrophes(t))).join(" ");
  const ownerToks = groundingTokens(cleanedOwner);
  const seen = new Set<string>();
  const out: MemoryLine[] = [];
  for (const line of addedLines) {
    const key = normStatement(line.text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const addedToks = groundingTokens(normApostrophes(line.text));
    const isGrounded =
      [...addedToks].some((tok) => ownerToks.has(tok)) ||
      STATE_TRANSITION_PAIRS.some(([ownerRe, addedRe]) => ownerRe.test(combinedOwner) && addedRe.test(line.text));
    if (isGrounded) out.push(line);
  }
  return out;
}

function isReplacementPairCompatible(removedText: string, addedText: string): boolean {
  const remWords = new Set(meaningfulTokens(removedText).filter((t) => !GENERIC_PAIR_VERBS.has(t)));
  const addWords = new Set(meaningfulTokens(addedText).filter((t) => !GENERIC_PAIR_VERBS.has(t)));
  for (const tok of remWords) {
    if (addWords.has(tok)) return true;
  }
  const remFacets = facetsOf(removedText);
  if (remFacets.size > 0) {
    const addFacets = facetsOf(addedText);
    for (const f of remFacets) {
      if (addFacets.has(f)) return true;
    }
  }
  return false;
}

/**
 * Match removed statements 1-to-1 with distinct, truly new, owner-grounded, directly compatible
 * replacements (requiring direct removed<->added compatibility so multi-update turns never cross-pair).
 */
function matchGroundedReplacements(
  scopeTexts: readonly string[],
  addedLines: readonly MemoryLine[],
  removedLines: readonly MemoryLine[],
  explicitTargets: ReadonlySet<string> | null,
): {
  unpaired: MemoryLine[];
  unusedGroundedAdded: MemoryLine[];
  matchedAddedKeys: Set<string>;
  matchedPairByRemKey: Map<string, MemoryLine>;
} {
  const groundedAdded = groundedDistinctAdditions(scopeTexts, addedLines);

  const usedAdded = new Set<number>();
  const matchedAddedKeys = new Set<string>();
  const matchedPairByRemKey = new Map<string, MemoryLine>();
  const unpaired: MemoryLine[] = [];
  for (const rem of removedLines) {
    const remKey = normStatement(rem.text);
    if (
      (explicitTargets && !explicitTargets.has(remKey)) ||
      isTokenSetProtectedByKeepClause(scopeTexts, new Set(meaningfulTokens(rem.text)))
    ) {
      unpaired.push(rem);
      continue;
    }
    let matchedIdx = -1;
    for (let i = 0; i < groundedAdded.length; i++) {
      if (usedAdded.has(i)) continue;
      if (isReplacementPairCompatible(rem.text, groundedAdded[i]!.text)) {
        matchedIdx = i;
        break;
      }
    }
    if (matchedIdx >= 0) {
      usedAdded.add(matchedIdx);
      const matchedLine = groundedAdded[matchedIdx]!;
      matchedAddedKeys.add(normStatement(matchedLine.text));
      matchedPairByRemKey.set(remKey, matchedLine);
    } else {
      unpaired.push(rem);
    }
  }
  const unusedGroundedAdded = groundedAdded.filter((_, idx) => !usedAdded.has(idx));
  return { unpaired, unusedGroundedAdded, matchedAddedKeys, matchedPairByRemKey };
}

function unpairedGroundedReplacements(
  scopeTexts: readonly string[],
  addedLines: readonly MemoryLine[],
  removedLines: readonly MemoryLine[],
  explicitTargets: ReadonlySet<string> | null,
): MemoryLine[] {
  return matchGroundedReplacements(scopeTexts, addedLines, removedLines, explicitTargets).unpaired;
}

function destructiveClausesOf(ownerText: readonly string[]): string[] {
  const clauses: string[] = [];
  for (const raw of ownerText) {
    const cleaned = stripKeepClauses(raw);
    for (const sent of cleaned.split(/[.!?;]+/)) {
      const s = sent.trim();
      if (!s) continue;
      const parts = s.split(/(?:,|\b(?:and|but)\b)/i).map((p) => p.trim()).filter(Boolean);
      const anyPartHasDelete = parts.some((p) => hasExplicitMemoryDeleteIntent([p]));
      if (parts.length > 1 && anyPartHasDelete) {
        for (const p of parts) {
          if (hasExplicitMemoryDeleteIntent([p]) || REMOVAL_STOP_PHRASE_RE.test(normApostrophes(p))) {
            clauses.push(p);
          }
        }
      } else if (
        hasExplicitMemoryDeleteIntent([s]) ||
        CORRECTION_INTENT_RE.test(s) ||
        REMOVAL_STOP_PHRASE_RE.test(normApostrophes(s)) ||
        REMOVE_RESET_INTENT_RE.test(s)
      ) {
        clauses.push(s);
      }
    }
  }
  return clauses;
}

/** True ONLY when a destructive clause explicitly takes the page itself as its grammatical object. */
function isWholePageRemovalAuthorized(ownerText: readonly string[], page: MemoryV2Page): boolean {
  if (ownerText.some((t) => CLEAR_ALL_MEMORY_RE.test(stripKeepClauses(t)))) return true;
  if (page.slug === "memory") return false;
  const pageTokens = rawPageLocatorTokens(page);
  if (!pageTokens.size) return false;
  if (isTokenSetProtectedByKeepClause(ownerText, new Set([...meaningfulTokens(page.slug.replace(/-/g, " ")), ...meaningfulTokens(page.title)]))) {
    return false;
  }
  if (isPageNameScopedAsItemLocator(ownerText, page)) return false;
  const fullForms = new Set([...pageTokens, page.slug.toLowerCase(), page.slug.replace(/-/g, " ").toLowerCase()]);
  const escaped = [...fullForms]
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const wholeRe = new RegExp(
    `\\b(?:forget|delete|remove|erase|clear|wipe|drop|reset)\\s+` +
      `(?:(?:everything|anything)\\s+(?:about|in|on)\\s+|all\\s+(?:of\\s+)?(?:my\\s+|the\\s+)?)?` +
      `(?:my\\s+|the\\s+)?(?:entire\\s+|whole\\s+|full\\s+)?(?:saved\\s+)?` +
      `(?:${escaped})(?:\\s+(?:page|notes?|section|list|facts?|items?|entries))?` +
      `(?=\\s*(?:$|[,.;?!]|\\b(?:from|in|of|now|please|too|completely|forever|entirely|altogether|but|and)\\b))`,
    "i",
  );
  return ownerText.some((t) => wholeRe.test(stripKeepClauses(t)));
}

/**
 * Compute which removed statements on `before` are NOT authorized by the owner's full instruction.
 * Invariant: explicit `targets` can NARROW permission, never expand it beyond owner scope;
 * `correct` requests require a grounded old->new replacement (never pure deletion).
 */
function unverifiedRemovedStatements(params: {
  before: MemoryV2Page;
  removedLines: readonly MemoryLine[];
  addedLines?: readonly MemoryLine[];
  ownerText: readonly string[];
  verified: VerifiedRequestSet;
  prevBySlug: ReadonlyMap<string, MemoryV2Page>;
  wholePageDropped?: boolean;
}): MemoryLine[] {
  const { before, removedLines, addedLines = [], ownerText, verified, prevBySlug, wholePageDropped = false } = params;
  if (!removedLines.length || before.slug === MEMORY_V2_FEED_PAGE) return [];
  const scopeTexts = ownerText.length ? ownerText : (verified.quotesByPage.get(before.slug) ?? []);
  // Pure addition instructions NEVER authorize removing existing statements.
  if (scopeTexts.length > 0 && scopeTexts.every(isPureAdditionRequest)) {
    return [...removedLines];
  }
  const pageActions = verified.actionsByPage.get(before.slug);
  const isCorrectOnly = Boolean(pageActions?.has("correct")) && !pageActions?.has("remove");
  const hasDeleteOrStop =
    hasExplicitMemoryDeleteIntent(scopeTexts) ||
    scopeTexts.some((t) => REMOVAL_STOP_PHRASE_RE.test(normApostrophes(t)));
  // Any replacement with new additions (`isCorrectOnly` or non-delete/non-stop) requires a distinct,
  // owner-grounded, directly compatible 1-to-1 replacement; unconfirmed pairs (including cross-script
  // messages that share no words/numbers) remain unpaired so the caller stages them cleanly in Pending.
  if (
    !wholePageDropped &&
    ((isCorrectOnly && addedLines.length > 0) ||
      ((isCorrectOnly || !hasDeleteOrStop) && !hasExplicitMemoryDeleteIntent(scopeTexts)))
  ) {
    const explicit = verified.hasExplicitTargets.has(before.slug)
      ? (verified.targetsByPage.get(before.slug) ?? new Set<string>())
      : null;
    const unpaired = unpairedGroundedReplacements(scopeTexts, addedLines, removedLines, explicit);
    if (addedLines.length > 0 && unpaired.length === 0) {
      return [];
    }
    if (addedLines.length > 0 && isCorrectOnly) {
      return unpaired;
    }
    if (!hasDeleteOrStop) {
      return addedLines.length > 0 ? unpaired : [...removedLines];
    }
  }
  const hasDestructiveOrCorrectionIntent =
    hasExplicitMemoryDeleteIntent(scopeTexts) ||
    scopeTexts.some((t) => CORRECTION_INTENT_RE.test(stripKeepClauses(t)) || REMOVAL_STOP_PHRASE_RE.test(normApostrophes(t)) || REMOVE_RESET_INTENT_RE.test(t));
  if (!hasDestructiveOrCorrectionIntent) {
    return [...removedLines];
  }
  // A pure deletion (zero distinct new statements) NEVER succeeds without explicit delete or stop intent
  // (e.g., "I speak Hindi now" or "I'm 31, not 30" can never delete an existing statement without a replacement).
  if (!addedLines.length && !hasDeleteOrStop) {
    return [...removedLines];
  }
  const wholePage = isWholePageRemovalAuthorized(scopeTexts, before);
  const hasExplicit = verified.hasExplicitTargets.has(before.slug);
  const explicitAllowed = verified.targetsByPage.get(before.slug) ?? new Set<string>();
  const pageTokens = new Set([
    ...meaningfulTokens(before.slug.replace(/-/g, " ")),
    ...meaningfulTokens(before.title),
  ]);
  const clauses = destructiveClausesOf(scopeTexts);
  const activeTexts = clauses.length > 0 ? clauses : scopeTexts;
  const locatorScoped = isPageNameScopedAsItemLocator(scopeTexts, before);
  const ownerWords = new Set(
    activeTexts
      .flatMap((t) => meaningfulTokens(stripKeepClauses(t)))
      .filter((tok) => !locatorScoped || !pageTokens.has(tok)),
  );
  const allStatements = statementsOf(before.body);
  const directMatches = new Set(
    allStatements
      .filter(({ text }) =>
        meaningfulTokens(text).some(
          (tok) => ownerWords.has(tok) && (hasDeleteOrStop || !GENERIC_PAIR_VERBS.has(tok)),
        ),
      )
      .map(({ text }) => normStatement(text)),
  );

  if (wholePage && !hasExplicit) {
    return removedLines.filter(({ text }) =>
      isTokenSetProtectedByKeepClause(scopeTexts, new Set(meaningfulTokens(text))),
    );
  }
  if (wholePage && hasExplicit) {
    return removedLines.filter(({ text }) =>
      !explicitAllowed.has(normStatement(text)) ||
      isTokenSetProtectedByKeepClause(scopeTexts, new Set(meaningfulTokens(text))),
    );
  }
  // NOT a whole-page request:
  if (directMatches.size > 0) {
    const allowed = hasExplicit
      ? new Set([...explicitAllowed].filter((t) => directMatches.has(t)))
      : directMatches;
    return removedLines.filter(({ text }) =>
      !allowed.has(normStatement(text)) ||
      isTokenSetProtectedByKeepClause(scopeTexts, new Set(meaningfulTokens(text))),
    );
  }
  // Pure `correct` request with ZERO new replacements NEVER deletes a statement without a direct word match
  // (closes "I no longer drink coffee" + correct targeting "Speaks Hindi", while preserving "I don't play chess anymore").
  if (isCorrectOnly && !addedLines.length && directMatches.size === 0) {
    return [...removedLines];
  }
  // Zero direct token overlap on this page (potential paraphrase like "Forget my board game").
  if (ownerWords.size > 0) {
    const otherPageWords = new Set<string>();
    for (const [otherSlug, otherPage] of prevBySlug) {
      if (otherSlug !== before.slug && !isMemoryV2CorePage(otherSlug)) {
        for (const tok of meaningfulTokens(otherSlug.replace(/-/g, " "))) otherPageWords.add(tok);
        for (const tok of meaningfulTokens(otherPage.title)) otherPageWords.add(tok);
        for (const st of statementsOf(otherPage.body)) {
          for (const tok of meaningfulTokens(st.text)) otherPageWords.add(tok);
        }
      }
    }
    if ([...ownerWords].some((tok) => otherPageWords.has(tok))) {
      return [...removedLines];
    }
    const beforeWords = new Set([
      ...pageTokens,
      ...allStatements.flatMap(({ text }) => meaningfulTokens(text)),
    ]);
    const hasDisjointTopic = [...ownerWords].some(
      (tok) => DISJOINT_TOPIC_WORDS.has(tok) && !beforeWords.has(tok),
    );
    const hasHypernym = [...ownerWords].some((tok) => HYPERNYM_ALLOWLIST.has(tok));
    const bareUnrelatedNoun =
      ownerWords.size === 1 &&
      ![...ownerWords].some((tok) => beforeWords.has(tok) || HYPERNYM_ALLOWLIST.has(tok));
    // Concrete non-hypernym request with zero overlap (e.g. "I no longer drink coffee", "I stopped smoking")
    // never authorizes deleting an unrelated fact uniformly across every fact type.
    if (hasDisjointTopic || bareUnrelatedNoun || !hasHypernym) {
      return [...removedLines];
    }
  }
  if (hasExplicit) {
    if (isCorrectOnly && !addedLines.length) {
      return [...removedLines];
    }
    if (!hasDeleteOrStop && !addedLines.length) {
      return [...removedLines];
    }
    return removedLines.filter(({ text }) =>
      !explicitAllowed.has(normStatement(text)) ||
      isTokenSetProtectedByKeepClause(scopeTexts, new Set(meaningfulTokens(text))),
    );
  }
  // Tolerant older-agent path (no `targets` emitted): allow partial paraphrased removal on a vouched page
  // (e.g., "Forget my old job" removing "Drives a van for Acme" while keeping "Speaks Hindi"),
  // NEVER allowing an entire multi-statement page to be dropped/emptied without explicit naming.
  if (verified.actionsByPage.has(before.slug) && !wholePageDropped && removedLines.length < allStatements.length) {
    return removedLines.filter(({ text }) =>
      isTokenSetProtectedByKeepClause(scopeTexts, new Set(meaningfulTokens(text))),
    );
  }
  return [...removedLines];
}

/**
 * The safety check every rewrite must pass before it is saved.
 *
 * A vanished page, or lost owner text on a hand-edited page, is put back unless
 * the owner verifiably asked for it; new facts offered beside that text are kept.
 * Several facts dropped without a request are put back, and pages beyond the
 * page limit are folded into the memory page. Rejects unparseable markers,
 * > 96k chars and a collapsed document. Owner
 * flags and `updated` stamps are always decided by the app, never by the model.
 */
export function validateMemoryV2Rewrite(params: {
  previous: string;
  proposed: string;
  mode: MemoryV2UpdateMode;
  /** Owner-authored text that drove this rewrite (chat user turns, edit instruction). */
  ownerText: readonly string[];
  ownerRequests?: readonly MemoryV2OwnerRequest[];
  now?: Date;
}): MemoryV2Validation {
  const proposedText = params.proposed.trim();
  if (!proposedText) return { ok: false, reason: "empty_document" };
  const next = parseMemoryV2(proposedText);
  if (!next.ok) return { ok: false, reason: `unparseable:${next.error}` };
  const explicitFolders = explicitFoldersOf(proposedText);

  const previous = isMemoryV2Markdown(params.previous) ? repairMemoryV2(params.previous) : emptyMemoryV2();
  const prev = parseMemoryV2(previous);
  const prevPages = prev.ok ? prev.pages : [];
  const prevBySlug = new Map(prevPages.map((page) => [page.slug, page]));
  const verified = verifiedRequests(params.ownerRequests ?? [], params.ownerText, params.mode, prevBySlug);
  const rawRequestedSlugs = new Set(
    (params.ownerRequests ?? []).map((r) => (typeof r?.page === "string" ? r.page.trim().toLowerCase() : "")).filter(Boolean),
  );
  const asked = verified.actionsByPage;
  const hasDeleteIntent = params.mode !== "import" && hasExplicitMemoryDeleteIntent(params.ownerText);
  const removalAskedEarly =
    [...asked.values()].some((actions) => actions.has("remove")) ||
    (params.mode !== "import" && hasDeleteIntent);
  if (!removalAskedEarly && previous.length > 2_000 && proposedText.length < previous.length * 0.6) {
    return { ok: false, reason: "size_collapsed" };
  }
  const today = todayIso(params.now);
  const restoredPages: string[] = [];
  const changedPages: string[] = [];
  const pendingConflicts: MemoryV2PendingConflict[] = [];
  let pendingOverflowCount = 0;
  const MAX_PENDING_CONFLICTS = 24;

  const pages: MemoryV2Page[] = [];
  for (const proposed of next.pages) {
    const before = prevBySlug.get(proposed.slug);
    const preservedFolder =
      before && !isMemoryV2CorePage(proposed.slug) && !explicitFolders.has(proposed.slug)
        ? before.folder
        : proposed.folder;
    const page = { ...proposed, folder: preservedFolder, body: cleanBody(proposed.body) };
    if (!before) {
      changedPages.push(page.slug);
      pages.push({ ...page, owner: false, updated: today });
      continue;
    }
    if (before.body === page.body) {
      const keepFolder = params.mode === "edit" || asked.has(page.slug) ? page.folder : before.folder;
      if (keepFolder !== before.folder) changedPages.push(page.slug);
      pages.push({ ...page, folder: keepFolder, owner: before.owner, updated: before.updated });
      continue;
    }
    const beforeStmts = statementsOf(before.body);
    const afterStmts = statementsOf(page.body);
    const beforeCounts = new Map<string, number>();
    for (const { text } of beforeStmts) {
      const k = normStatement(text);
      if (k) beforeCounts.set(k, (beforeCounts.get(k) ?? 0) + 1);
    }
    const afterCounts = new Map<string, number>();
    for (const { text } of afterStmts) {
      const k = normStatement(text);
      if (k) afterCounts.set(k, (afterCounts.get(k) ?? 0) + 1);
    }
    const beforeNormSet = new Set(beforeCounts.keys());
    const seenRem = new Set<string>();
    // Count copies (do not compare sets): if a fact appeared twice and one copy was replaced/deleted,
    // its copy count decreased and it MUST enter `removedLines` so the replacement is validated and
    // every surviving duplicate copy is retired once approved.
    const removedLines = beforeStmts.filter(({ text }) => {
      const k = normStatement(text);
      if (!k || (afterCounts.get(k) ?? 0) >= (beforeCounts.get(k) ?? 0) || seenRem.has(k)) return false;
      seenRem.add(k);
      return true;
    });
    const seenAdd = new Set<string>();
    const addedLines = afterStmts.filter(({ text }) => {
      const k = normStatement(text);
      if (!k || beforeNormSet.has(k) || seenAdd.has(k)) return false;
      seenAdd.add(k);
      return true;
    });

    // Rule 1: Protect ANY page or specific removed line (owner or non-owner, chat or edit mode)
    // explicitly shielded by a keep / "do not delete" clause against destructive rewrites.
    if (params.mode !== "import" && removedLines.length > 0 && isProtectedByKeepClause(params.ownerText, before, removedLines)) {
      if (params.mode === "edit") {
        return { ok: false, reason: `protected_by_keep_clause:${page.slug}` };
      }
      restoredPages.push(page.slug);
      pages.push(before);
      continue;
    }

    // Rule 2: Unified per-statement scope & Pending conflict enforcement across BOTH owner and One pages,
    // BOTH chat and edit modes, named and unnamed. Work from the ORIGINAL body plus ONLY approved changes
    // so unasked, duplicate-copy, or overflowed edits NEVER half-modify active memory.
    const allPureAdditions = params.ownerText.length > 0 && params.ownerText.every(isPureAdditionRequest);
    const beforeIndexByKey = new Map<string, number>();
    beforeStmts.forEach(({ text }, idx) => {
      const k = normStatement(text);
      if (k && !beforeIndexByKey.has(k)) beforeIndexByKey.set(k, idx);
    });
    const afterIndexByKey = new Map<string, number>();
    afterStmts.forEach(({ text }, idx) => {
      const k = normStatement(text);
      if (k && !afterIndexByKey.has(k)) afterIndexByKey.set(k, idx);
    });
    const removedKeySetAll = new Set(removedLines.map(({ text }) => normStatement(text)));
    const keptBefore = beforeStmts.filter(({ text }) => {
      const k = normStatement(text);
      return Boolean(k) && !removedKeySetAll.has(k) && (afterCounts.get(k) ?? 0) > 0;
    });
    const makeConflict = (existingLine: string, proposedLine: string): MemoryV2PendingConflict => {
      const revHash = statementRevisionHash(before.slug, existingLine);
      return {
        id: `${before.slug}:${revHash.slice(3, 15)}:${fnv1a64Hex(`${existingLine}->${proposedLine}`).slice(0, 8)}`,
        page: before.slug,
        existing: existingLine,
        proposed: proposedLine,
        baseRevisionHash: revHash,
        baseUpdated: before.updated,
        question: `Replace "${existingLine.replace(/^\s*[-*+]\s+/, "")}" with "${proposedLine.replace(/^\s*[-*+]\s+/, "")}" on ${before.title}?`,
      };
    };

    const effectiveRemovedForScope =
      !before.owner &&
      params.mode === "chat" &&
      !asked.has(page.slug) &&
      !rawRequestedSlugs.has(page.slug) &&
      !allPureAdditions &&
      !hasDeleteIntent
        ? (() => {
            const afterTokenSets = statementsOf(page.body).map(({ text }) => tokensOf(text));
            return removedLines.filter(({ text }) => coverage(text, afterTokenSets) < 0.5);
          })()
        : removedLines;

    const explicitTargetsEarly = verified.hasExplicitTargets.has(page.slug)
      ? (verified.targetsByPage.get(page.slug) ?? new Set<string>())
      : null;

    // Resolve verified 1-to-1 replacements FIRST so lines already replacing a dropped fact
    // (e.g., "Lives in Rome -> Lives in Paris" beside "Works from home", or "Is 30 -> Is 31"
    // beside "Has volunteered for 10 years") never trigger false append conflicts against kept facts.
    const preMatched =
      params.mode !== "import" && page.slug !== MEMORY_V2_FEED_PAGE && effectiveRemovedForScope.length > 0 && addedLines.length > 0
        ? matchGroundedReplacements(params.ownerText, addedLines, effectiveRemovedForScope, explicitTargetsEarly)
        : {
            unpaired: effectiveRemovedForScope,
            unusedGroundedAdded: [] as MemoryLine[],
            matchedAddedKeys: new Set<string>(),
            matchedPairByRemKey: new Map<string, MemoryLine>(),
          };

    // Detect conflicting additions against KEPT statements even when removedLines is empty (e.g. appending
    // "Is 31 years old" beside kept "Is 30 years old", or "Is vegetarian" beside "Eats chicken often").
    const appendConflictKeys = new Set<string>();
    const appendConflicts: MemoryV2PendingConflict[] = [];
    let appendOverflow = 0;
    const seenAppendTargets = new Set<string>();
    if (params.mode !== "import" && page.slug !== MEMORY_V2_FEED_PAGE && addedLines.length > 0 && keptBefore.length > 0) {
      for (const addLine of addedLines) {
        const addKey = normStatement(addLine.text);
        if (!addKey || preMatched.matchedAddedKeys.has(addKey)) continue;
        const addFacets = appendConflictFacetsOf(addLine.text);
        if (!addFacets.size) continue;
        const conflict = keptBefore.find(({ text }) => {
          const kFacets = appendConflictFacetsOf(text);
          return [...addFacets].some((f) => kFacets.has(f));
        });
        if (conflict) {
          const conflictKey = normStatement(conflict.text);
          appendConflictKeys.add(addKey);
          if (!seenAppendTargets.has(conflictKey)) {
            seenAppendTargets.add(conflictKey);
            if (pendingConflicts.length + appendConflicts.length < MAX_PENDING_CONFLICTS) {
              appendConflicts.push(makeConflict(conflict.text, addLine.text));
            } else {
              appendOverflow += 1;
            }
          }
        }
      }
    }

    /** Rebuild the page strictly from the ORIGINAL `before.body` applying ONLY approved edits. */
    const buildBodyFromOriginal = (opts: {
      unverifiedKeys: ReadonlySet<string>;
      blockedAddedKeys: ReadonlySet<string>;
    }): string => {
      const removedKeySet = new Set(effectiveRemovedForScope.map(({ text }) => normStatement(text)));
      const groundedAddSet = new Set(
        groundedDistinctAdditions(params.ownerText, addedLines).map(({ text }) => normStatement(text)),
      );
      const replacedRemKeys = new Set<string>();
      const outLines: string[] = [];
      for (const origLine of before.body.split("\n")) {
        const k = normStatement(origLine);
        if (k && removedKeySet.has(k) && !opts.unverifiedKeys.has(k)) {
          // Write an approved replacement ONCE and retire EVERY copy sharing the same canonical key (same for Forget).
          if (!replacedRemKeys.has(k)) {
            replacedRemKeys.add(k);
            const matchedNew = preMatched.matchedPairByRemKey.get(k);
            if (matchedNew) {
              const trimmedNew = matchedNew.text.trim();
              const bulleted = /^\s*[-*+]\s/.test(origLine) && !/^\s*[-*+]\s/.test(trimmedNew)
                ? `- ${trimmedNew}`
                : trimmedNew;
              outLines.push(bulleted);
            }
          }
          continue;
        }
        outLines.push(origLine);
      }
      const survivingFacets = new Set<number>();
      const survivingKeys = new Set<string>();
      for (const l of outLines) {
        const k = normStatement(l);
        if (k) {
          survivingKeys.add(k);
          for (const f of appendConflictFacetsOf(l)) survivingFacets.add(f);
        }
      }
      const approvedPureAdditions: MemoryLine[] = [];
      for (const addLine of addedLines) {
        const k = normStatement(addLine.text);
        if (
          !k ||
          survivingKeys.has(k) ||
          preMatched.matchedAddedKeys.has(k) ||
          opts.blockedAddedKeys.has(k) ||
          !groundedAddSet.has(k)
        ) {
          continue;
        }
        const fHere = appendConflictFacetsOf(addLine.text);
        if ([...fHere].some((f) => survivingFacets.has(f))) continue;
        survivingKeys.add(k);
        approvedPureAdditions.push(addLine);
      }
      const baseBody = cleanBody(outLines.join("\n"));
      return approvedPureAdditions.length > 0 ? insertMemoryV2Lines(baseBody, approvedPureAdditions) : baseBody;
    };

    const enforcePerStatement =
      params.mode !== "import" &&
      page.slug !== MEMORY_V2_FEED_PAGE &&
      effectiveRemovedForScope.length > 0;
    if (enforcePerStatement) {
      const unverified =
        !before.owner &&
        params.mode === "chat" &&
        !asked.has(page.slug) &&
        !rawRequestedSlugs.has(page.slug) &&
        !allPureAdditions &&
        !hasDeleteIntent
          ? preMatched.unpaired
          : unverifiedRemovedStatements({
              before,
              removedLines: effectiveRemovedForScope,
              addedLines,
              ownerText: params.ownerText,
              verified,
              prevBySlug,
            });

      if (unverified.length > 0) {
        // Word grounding decides AUTO-SAVE vs ASK — never refuse. When a verified `correct` request
        // names an existing target line on the page and the model supplied a distinct new line (not
        // already equal to a kept line and not spoofing a kept single-valued facet), stage it as Pending
        // (1 question per target line, capped at 24; overflow beyond 24 is counted and NEVER touches the page).
        const pageActions = verified.actionsByPage.get(page.slug);
        const isCorrectReq = Boolean(pageActions?.has("correct")) && !pageActions?.has("remove");
        const explicitTargets = explicitTargetsEarly;
        const remainingUnusedAdded = addedLines.filter(({ text }) => {
          const k = normStatement(text);
          return Boolean(k) && !preMatched.matchedAddedKeys.has(k) && !appendConflictKeys.has(k) && !beforeNormSet.has(k);
        });
        const blockedAddedKeys = new Set<string>(appendConflictKeys);
        const stagedConflicts: MemoryV2PendingConflict[] = [...appendConflicts];
        let pageOverflow = appendOverflow;
        let remainingUnexplained: MemoryLine[] = [...unverified];

        const keptFacetUnion = new Set<number>();
        for (const k of keptBefore) {
          for (const f of facetsOf(k.text)) keptFacetUnion.add(f);
        }
        const eligibleUnusedAdded = remainingUnusedAdded.filter(
          ({ text }) => ![...facetsOf(text)].some((f) => keptFacetUnion.has(f)),
        );
        const seenPendingTargets = new Set<string>(stagedConflicts.map((c) => normStatement(c.existing)));
        if (isCorrectReq && !allPureAdditions && eligibleUnusedAdded.length > 0) {
          const nextUnexplained: MemoryLine[] = [];
          const usedIdx = new Set<number>();
          for (const rem of unverified) {
            const remKey = normStatement(rem.text);
            const targetOk = !explicitTargets || explicitTargets.has(remKey);
            const keepProtected = isTokenSetProtectedByKeepClause(params.ownerText, new Set(meaningfulTokens(rem.text)));
            const remPos = beforeIndexByKey.get(remKey);
            // Pair by exact line position in the rewrite first (so multi-update turns never cross-pair),
            // then fall back to the next unused eligible distinct addition.
            let availIdx =
              remPos !== undefined
                ? eligibleUnusedAdded.findIndex(
                    (cand, i) => !usedIdx.has(i) && afterIndexByKey.get(normStatement(cand.text)) === remPos,
                  )
                : -1;
            if (availIdx < 0) {
              availIdx = eligibleUnusedAdded.findIndex((_, i) => !usedIdx.has(i));
            }
            if (targetOk && !keepProtected && !seenPendingTargets.has(remKey) && availIdx >= 0) {
              usedIdx.add(availIdx);
              seenPendingTargets.add(remKey);
              const candAdd = eligibleUnusedAdded[availIdx]!;
              // ALWAYS block the unconfirmed addition (including overflow past 24) from touching the page!
              blockedAddedKeys.add(normStatement(candAdd.text));
              if (pendingConflicts.length + stagedConflicts.length < MAX_PENDING_CONFLICTS) {
                stagedConflicts.push(makeConflict(rem.text, candAdd.text));
              } else {
                pageOverflow += 1;
              }
            } else {
              nextUnexplained.push(rem);
            }
          }
          remainingUnexplained = nextUnexplained;
        }

        const hasStagedOrOverflow = stagedConflicts.length > 0 || pageOverflow > 0;
        const mustFailClosed =
          params.mode === "edit" ||
          (before.owner && (hasDeleteIntent || asked.has(page.slug) || verified.hasExplicitTargets.has(page.slug)));
        if ((!hasStagedOrOverflow || remainingUnexplained.length > 0) && mustFailClosed) {
          return {
            ok: false,
            reason: verified.hasExplicitTargets.has(page.slug) || asked.has(page.slug)
              ? `unverified_statement_removal:${page.slug}`
              : before.owner
                ? `unverified_owner_page_edit:${page.slug}`
                : `unverified_page_edit:${page.slug}`,
          };
        }
        pendingConflicts.push(...stagedConflicts);
        pendingOverflowCount += pageOverflow;
        const unverifiedKeys = new Set(unverified.map(({ text }) => normStatement(text)));
        const rebuiltBody = buildBodyFromOriginal({ unverifiedKeys, blockedAddedKeys });
        restoredPages.push(page.slug);
        if (rebuiltBody === before.body) {
          pages.push(before);
        } else {
          pages.push({ ...page, body: rebuiltBody, owner: before.owner, updated: today });
          changedPages.push(page.slug);
        }
        continue;
      }
    }

    if (appendConflicts.length > 0 || appendOverflow > 0) {
      pendingConflicts.push(...appendConflicts);
      pendingOverflowCount += appendOverflow;
      const rebuiltBody = buildBodyFromOriginal({
        unverifiedKeys: new Set(),
        blockedAddedKeys: appendConflictKeys,
      });
      if (rebuiltBody === before.body) {
        pages.push(before);
      } else {
        pages.push({ ...page, body: rebuiltBody, owner: before.owner, updated: today });
        changedPages.push(page.slug);
      }
      continue;
    }

    // General guard (Rule 2): an ungrounded or target-paired new line accompanying a `correct` request
    // may NEVER pass silently as a plain addition beside an untouched target; ask via Pending or withhold it.
    // Genuinely unrelated, owner-grounded sibling additions (e.g. "Plays violin" alongside a backend-staged
    // conflict on "Drives a Honda Civic") remain permitted.
    const pageActionsLate = verified.actionsByPage.get(page.slug);
    const isCorrectOnlyLate = Boolean(pageActionsLate?.has("correct")) && !pageActionsLate?.has("remove");
    if (
      params.mode !== "import" &&
      page.slug !== MEMORY_V2_FEED_PAGE &&
      isCorrectOnlyLate &&
      !allPureAdditions &&
      addedLines.length > 0 &&
      effectiveRemovedForScope.length === 0
    ) {
      const groundedLateSet = new Set(
        groundedDistinctAdditions(params.ownerText, addedLines).map(({ text }) => normStatement(text)),
      );
      const targetLines = explicitTargetsEarly
        ? beforeStmts.filter(({ text }) => explicitTargetsEarly.has(normStatement(text)))
        : [];
      const blockedCorrectAdds = new Set<string>();
      const correctConflicts: MemoryV2PendingConflict[] = [];
      let correctOverflow = 0;
      const seenCorrectTargets = new Set<string>();
      for (const addLine of addedLines) {
        const ak = normStatement(addLine.text);
        if (!ak) continue;
        const isGroundedLate = groundedLateSet.has(ak);
        const compatibleTarget = targetLines.find(({ text }) => {
          const tk = normStatement(text);
          if (!tk || seenCorrectTargets.has(tk)) return false;
          if (isTokenSetProtectedByKeepClause(params.ownerText, new Set(meaningfulTokens(text)))) return false;
          return (
            !isGroundedLate ||
            isReplacementPairCompatible(text, addLine.text) ||
            [...appendConflictFacetsOf(addLine.text)].some((f) => appendConflictFacetsOf(text).has(f))
          );
        });
        if (isGroundedLate && !compatibleTarget) continue;
        blockedCorrectAdds.add(ak);
        if (compatibleTarget) {
          seenCorrectTargets.add(normStatement(compatibleTarget.text));
          if (pendingConflicts.length + correctConflicts.length < MAX_PENDING_CONFLICTS) {
            correctConflicts.push(makeConflict(compatibleTarget.text, addLine.text));
          } else {
            correctOverflow += 1;
          }
        }
      }
      if (blockedCorrectAdds.size > 0) {
        pendingConflicts.push(...correctConflicts);
        pendingOverflowCount += correctOverflow;
        const rebuiltBody = buildBodyFromOriginal({
          unverifiedKeys: new Set(),
          blockedAddedKeys: blockedCorrectAdds,
        });
        restoredPages.push(page.slug);
        if (rebuiltBody === before.body) {
          pages.push(before);
        } else {
          pages.push({ ...page, body: rebuiltBody, owner: before.owner, updated: today });
          changedPages.push(page.slug);
        }
        continue;
      }
    }

    // Rule 1 duplicate retirement on fully approved updates/forgets: when a fact existed in multiple copies
    // and the rewrite approved replacing/forgetting it, retire every surviving copy sharing that key.
    const hasSurvivingDuplicateCopy =
      params.mode !== "import" &&
      page.slug !== MEMORY_V2_FEED_PAGE &&
      effectiveRemovedForScope.some(({ text }) => (afterCounts.get(normStatement(text)) ?? 0) > 0);
    if (hasSurvivingDuplicateCopy) {
      const dedupedBody = buildBodyFromOriginal({
        unverifiedKeys: new Set(),
        blockedAddedKeys: new Set(),
      });
      if (dedupedBody === before.body) {
        pages.push(before);
      } else {
        changedPages.push(page.slug);
        pages.push({ ...page, body: dedupedBody, owner: before.owner, updated: today });
      }
      continue;
    }

    if (before.owner && !asked.has(page.slug) && !onlyAddsTo(before.body, page.body)) {
      if (params.mode === "edit" || hasDeleteIntent) {
        if (ownerTargetsPageOrLines(params.ownerText, before, removedLines, addedLines)) {
          changedPages.push(page.slug);
          pages.push({ ...page, owner: before.owner, updated: today });
          continue;
        }
        // Never silently resurrect deleted/edited lines behind `{ ok: true }` on an
        // explicit edit or delete instruction: fail closed so caller retries or surfaces error.
        return { ok: false, reason: `unverified_owner_page_edit:${page.slug}` };
      }
      restoredPages.push(page.slug);
      const added = newFactsFor(before.body, page.body, params.ownerText);
      if (!added.length) {
        pages.push(before);
        continue;
      }
      changedPages.push(page.slug);
      pages.push({ ...before, body: insertMemoryV2Lines(before.body, added), updated: today });
      continue;
    }
    // Enforce authority on destructive edits to non-owner pages in edit mode (blocks "Add pottery",
    // "Delete trips" editing hobbies, etc., while allowing legitimate corrections like "I now work at Hussh").
    if (
      !before.owner &&
      page.slug !== MEMORY_V2_FEED_PAGE &&
      !asked.has(page.slug) &&
      params.mode === "edit" &&
      removedLines.length > 0
    ) {
      if (!ownerTargetsPageOrLines(params.ownerText, before, removedLines, addedLines)) {
        return { ok: false, reason: `unverified_page_edit:${page.slug}` };
      }
    }
    changedPages.push(page.slug);
    pages.push({ ...page, owner: before.owner, updated: today });
  }
  const slugs = new Set(pages.map((page) => page.slug));
  for (const before of prevPages) {
    if (slugs.has(before.slug)) continue;
    const beforeStatements = statementsOf(before.body);
    const hasRequestOrIntent =
      Boolean(asked.get(before.slug)?.has("remove")) ||
      ((params.mode === "edit" || hasDeleteIntent) &&
        ownerTargetsPageOrLines(params.ownerText, before, beforeStatements));
    const unverifiedOnDrop =
      params.mode !== "import" && beforeStatements.length > 0 && before.slug !== MEMORY_V2_FEED_PAGE
        ? unverifiedRemovedStatements({
            before,
            removedLines: beforeStatements,
            ownerText: params.ownerText,
            verified,
            prevBySlug,
            wholePageDropped: true,
          })
        : [];
    const removalAuthorized = hasRequestOrIntent && unverifiedOnDrop.length === 0;
    if (removalAuthorized) {
      changedPages.push(before.slug);
      // A core page is emptied, never removed.
      const empty = corePages().find((page) => page.slug === before.slug);
      if (empty) pages.push({ ...empty, updated: today });
      continue;
    }
    // Putting back a page with no text resurrects nothing. An agent from before
    // `style.md` leaves that page out, which must not fail a forget request.
    if (memoryV2PageHasText(before.body) && (hasDeleteIntent || (params.mode === "edit" && before.owner) || Boolean(asked.get(before.slug)?.has("remove")))) {
      // Never silently resurrect or drop collateral lines when a whole page is omitted under an explicit
      // delete, owner edit, or item-scoped request: fail closed so Pottery / other facts are never lost.
      return {
        ok: false,
        reason: unverifiedOnDrop.length > 0 && hasRequestOrIntent
          ? `unverified_statement_removal:${before.slug}`
          : `unverified_page_removal:${before.slug}`,
      };
    }
    restoredPages.push(before.slug);
    pages.push(before);
  }
  const addTo = (slug: string, lines: readonly MemoryLine[]) => {
    const index = pages.findIndex((page) => page.slug === slug);
    const page = pages[index]!;
    const body = insertMemoryV2Lines(page.body, lines);
    pages[index] = { ...page, body, updated: today };
    if (!changedPages.includes(slug)) changedPages.push(slug);
  };
  const PRIVATE_OVERFLOW_FOLDERS = new Set<string>(["health", "financial", "relationships", "career", "identity", "notes"]);
  // A full document keeps the new facts; only an extra non-private page may fold into memory.md.
  while (pages.length > MEMORY_V2_MAX_PAGES) {
    const extra = pages.findLastIndex((page) => !prevBySlug.has(page.slug));
    if (extra < 0) return { ok: false, reason: "too_many_pages" };
    const candidate = pages[extra]!;
    if (candidate.slug !== MEMORY_V2_FEED_PAGE && PRIVATE_OVERFLOW_FOLDERS.has(candidate.folder ?? "notes")) {
      return { ok: false, reason: "too_many_pages" };
    }
    const [page] = pages.splice(extra, 1);
    changedPages.splice(changedPages.indexOf(page!.slug), 1);
    // The feed page only repeats other pages: with no room it is left out, never
    // poured into memory.md as facts.
    if (page!.slug === MEMORY_V2_FEED_PAGE) continue;
    addTo("memory", page!.body.split("\n").filter((line) => line.trim() && !HEADING_RE.test(line))
      .map((line) => ({ heading: "## Facts", text: /^\s*[-*+]\s/.test(line) ? line.trim() : `- ${line.trim()}` })));
  }
  // An explicit edit does what the owner wrote; chat and imports may not quietly lose facts.
  if (params.mode !== "edit") {
    const lost = lostFacts(prevPages, pages, params.ownerText, asked, hasDeleteIntent);
    if ([...lost.values()].flat().length > UNASKED_FACT_LOSS_LIMIT) {
      for (const [slug, lines] of lost) addTo(pages.some((page) => page.slug === slug) ? slug : "memory", lines);
    }
  }

  const markdown = serializePreservingUntouched(params.previous, pages, new Set(changedPages));
  if (markdown.length > MEMORY_V2_MAX_CHARS) return { ok: false, reason: "too_large" };
  const removalAsked =
    [...asked.values()].some((actions) => actions.has("remove")) ||
    (params.mode !== "import" && hasDeleteIntent);
  if (!removalAsked && previous.length > 2_000 && markdown.length < previous.length * 0.6) {
    return { ok: false, reason: "size_collapsed" };
  }
  const removalPageSet = new Set(
    [...asked].filter(([, actions]) => actions.has("remove")).map(([slug]) => slug),
  );
  if (params.mode === "edit" || hasDeleteIntent) {
    const afterBySlug = new Map(pages.map((page) => [page.slug, page]));
    for (const before of prevPages) {
      if (before.slug === MEMORY_V2_FEED_PAGE) continue;
      const after = afterBySlug.get(before.slug);
      if (!after) {
        removalPageSet.add(before.slug);
        continue;
      }
      const afterSet = new Set(statementsOf(after.body).map((b) => b.text));
      const dropped = statementsOf(before.body).filter((b) => !afterSet.has(b.text));
      if (dropped.length > 0 && ownerTargetsPageOrLines(params.ownerText, before, dropped)) {
        removalPageSet.add(before.slug);
      }
    }
  }
  const removalPages = [...removalPageSet];
  return {
    ok: true,
    markdown,
    changedPages,
    restoredPages,
    removalPages,
    ...(pendingConflicts.length > 0 ? { pendingConflicts } : {}),
    ...(pendingOverflowCount > 0 ? { pendingOverflowCount } : {}),
  };
}

/**
 * Resolve a staged Pending memory conflict bound to its exact statement revision hash (`s1:...`).
 * Edits ONLY the single line whose exact text and hash match (never normalized collisions like
 * `Uses C` vs `Uses C++`, and only the first match if two lines are identical).
 */
export function applyPendingMemoryConflictResolution(params: {
  currentMarkdown: string;
  conflict: MemoryV2PendingConflict;
  decision: "replace" | "keep_existing";
  ownerUserId?: string;
  forgottenTombstones?: readonly string[];
  forgottenStatements?: readonly string[];
  now?: Date;
}): { ok: true; markdown: string } | { ok: false; reason: "wrong_owner" | "stale_revision" | "forgotten_statement" | "page_missing" } {
  if (params.conflict.ownerUserId && params.ownerUserId && params.conflict.ownerUserId !== params.ownerUserId) {
    return { ok: false, reason: "wrong_owner" };
  }
  const page = readMemoryV2Page(params.currentMarkdown, params.conflict.page);
  if (!page) return { ok: false, reason: "page_missing" };
  const tombstoneSet = new Set<string>([
    ...(params.forgottenTombstones ?? []),
    ...(params.forgottenStatements ?? []).map((s) => memoryFactTombstoneId(s)),
  ]);
  if (
    tombstoneSet.has(memoryFactTombstoneId(params.conflict.proposed)) ||
    tombstoneSet.has(memoryFactTombstoneId(params.conflict.existing))
  ) {
    return { ok: false, reason: "forgotten_statement" };
  }
  const lines = page.body.split("\n");
  let targetLineIdx = -1;
  if (params.conflict.baseRevisionHash.startsWith("s1:")) {
    const exactExisting = params.conflict.existing.trim();
    targetLineIdx = lines.findIndex((line) => {
      const trimmed = line.trim();
      return (
        trimmed === exactExisting &&
        statementRevisionHash(page.slug, trimmed) === params.conflict.baseRevisionHash
      );
    });
    if (targetLineIdx < 0) {
      return { ok: false, reason: "stale_revision" };
    }
  } else {
    const existingKey = normStatement(params.conflict.existing);
    targetLineIdx = lines.findIndex((line) => normStatement(line) === existingKey);
    if (
      targetLineIdx < 0 ||
      pageContentHash(page.body) !== params.conflict.baseRevisionHash ||
      page.updated !== params.conflict.baseUpdated
    ) {
      return { ok: false, reason: "stale_revision" };
    }
  }
  if (params.decision === "keep_existing") {
    return { ok: true, markdown: params.currentMarkdown };
  }
  const targetKey = normStatement(lines[targetLineIdx]!);
  const formattedProposed = (line: string): string => {
    const trimmed = params.conflict.proposed.trim();
    if (/^\s*[-*+]\s/.test(line) && !/^\s*[-*+]\s/.test(trimmed)) {
      return `- ${trimmed}`;
    }
    return trimmed;
  };
  // Write the replacement ONCE at the exact target line and retire any duplicate copies sharing the
  // same symbol-preserving canonical key (keeps C, C++, C# distinct while retiring repeated copies).
  const updatedLines: string[] = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    if (idx === targetLineIdx) {
      updatedLines.push(formattedProposed(line));
      continue;
    }
    if (targetKey && normStatement(line) === targetKey) {
      continue;
    }
    updatedLines.push(line);
  }
  const updatedBody = updatedLines.join("\n");
  return {
    ok: true,
    markdown: spliceMemoryV2Page(params.currentMarkdown, page.slug, updatedBody, {
      folder: page.folder ?? undefined,
      owner: page.owner,
      now: params.now,
    }),
  };
}

/**
 * When a Pending conflict becomes stale because its target statement was edited in place,
 * build a refreshed conflict bound to the updated current statement on that page (or null if gone/applied).
 */
export function refreshStalePendingConflict(params: {
  currentMarkdown: string;
  conflict: MemoryV2PendingConflict;
  forgottenTombstones?: readonly string[];
}): MemoryV2PendingConflict | null {
  const page = readMemoryV2Page(params.currentMarkdown, params.conflict.page);
  if (!page) return null;
  const tombstones = new Set(params.forgottenTombstones ?? []);
  if (tombstones.has(memoryFactTombstoneId(params.conflict.proposed))) return null;
  const proposedKey = normStatement(params.conflict.proposed);
  const currentStmts = statementsOf(page.body);
  if (currentStmts.some(({ text }) => normStatement(text) === proposedKey)) return null;
  const oldWords = new Set(meaningfulTokens(params.conflict.existing).filter((t) => !GENERIC_PAIR_VERBS.has(t)));
  if (oldWords.size === 0) return null;
  const matches = currentStmts.filter(({ text }) => {
    const wordsHere = new Set(meaningfulTokens(text).filter((t) => !GENERIC_PAIR_VERBS.has(t)));
    return [...oldWords].some((w) => wordsHere.has(w));
  });
  if (matches.length !== 1) return null;
  const currentLine = matches[0]!.text;
  if (tombstones.has(memoryFactTombstoneId(currentLine))) return null;
  const revHash = statementRevisionHash(page.slug, currentLine);
  return {
    ...params.conflict,
    id: `${page.slug}:${revHash.slice(3, 15)}:${fnv1a64Hex(`${currentLine}->${params.conflict.proposed}`).slice(0, 8)}`,
    existing: currentLine,
    baseRevisionHash: revHash,
    baseUpdated: page.updated,
    question: `Replace "${currentLine.replace(/^\s*[-*+]\s+/, "")}" with "${params.conflict.proposed.replace(/^\s*[-*+]\s+/, "")}" on ${page.title}?`,
  };
}

/** Bullets a feed page may hold; the writer is asked for fewer. */
const MEMORY_V2_FEED_MAX_BULLETS = 40;

/**
 * Puts the writer's `feed` page into the saved document and takes nothing else
 * from its answer: every other page stays exactly as it was. A `feed` page the
 * owner wrote by hand is never replaced. `changed` is false when the page is
 * already the same.
 */
export function spliceMemoryV2FeedPage(params: { previous: string; proposed: string; now?: Date }):
  { ok: true; markdown: string; changed: boolean } | { ok: false; reason: string } {
  if (!isMemoryV2Markdown(params.previous)) return { ok: false, reason: "not_paged" };
  const current = parseMemoryV2(repairMemoryV2(params.previous));
  if (!current.ok) return { ok: false, reason: `unparseable:${current.error}` };
  const next = parseMemoryV2(params.proposed.trim());
  if (!next.ok) return { ok: false, reason: `unparseable:${next.error}` };
  const offered = next.pages.find((page) => page.slug === MEMORY_V2_FEED_PAGE);
  const body = offered ? cleanBody(offered.body) : "";
  if (!memoryV2PageHasText(body)) return { ok: false, reason: "no_feed_page" };
  if (bulletsOf(body).length > MEMORY_V2_FEED_MAX_BULLETS) return { ok: false, reason: "feed_page_too_long" };
  const index = current.pages.findIndex((page) => page.slug === MEMORY_V2_FEED_PAGE);
  const existing = index >= 0 ? current.pages[index]! : null;
  if (existing?.owner) return { ok: false, reason: "owner_page" };
  if (existing && existing.body === body) return { ok: true, markdown: serializeMemoryV2(current.pages), changed: false };
  if (!existing && current.pages.length >= MEMORY_V2_MAX_PAGES) return { ok: false, reason: "too_many_pages" };
  const feed: MemoryV2Page = {
    slug: MEMORY_V2_FEED_PAGE, folder: "preferences", updated: todayIso(params.now), owner: false,
    title: titleOf(MEMORY_V2_FEED_PAGE, body), body,
  };
  const pages = existing
    ? current.pages.map((page, at) => (at === index ? feed : page))
    : [...current.pages, feed];
  const markdown = serializeMemoryV2(pages);
  if (markdown.length > MEMORY_V2_MAX_CHARS) return { ok: false, reason: "too_large" };
  return { ok: true, markdown, changed: true };
}

export type MemoryV2Revision = { id?: string; markdown: string; saved_at: string; reason: string };

let memoryV2RevisionSeq = 0;
function nextMemoryV2RevisionId(now: Date): string {
  memoryV2RevisionSeq += 1;
  const rand = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `rev_${now.getTime().toString(36)}_${memoryV2RevisionSeq.toString(36)}_${rand}`;
}

/** Push the previous document onto the bounded ring (newest first). */
export function pushMemoryV2Revision(
  existing: unknown,
  previousMarkdown: string,
  reason: string,
  now: Date = new Date(),
): MemoryV2Revision[] {
  const ring = readMemoryV2Revisions(existing);
  if (!isMemoryV2Markdown(previousMarkdown)) return ring;
  if (ring[0]?.markdown === previousMarkdown) return ring;
  const next = [{ id: nextMemoryV2RevisionId(now), markdown: previousMarkdown, saved_at: now.toISOString(), reason: reason.slice(0, 64) }, ...ring];
  const bounded: MemoryV2Revision[] = [];
  let total = 0;
  for (const revision of next) {
    if (bounded.length >= MEMORY_V2_REVISION_LIMIT) break;
    if (total + revision.markdown.length > MEMORY_V2_REVISION_MAX_TOTAL_CHARS) break;
    bounded.push(revision);
    total += revision.markdown.length;
  }
  return bounded;
}

export function readMemoryV2Revisions(value: unknown): MemoryV2Revision[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is MemoryV2Revision =>
      Boolean(entry) &&
      typeof entry === "object" &&
      typeof (entry as MemoryV2Revision).markdown === "string" &&
      typeof (entry as MemoryV2Revision).saved_at === "string" &&
      typeof (entry as MemoryV2Revision).reason === "string" &&
      ((entry as MemoryV2Revision).id === undefined || typeof (entry as MemoryV2Revision).id === "string"),
  );
}

/** Preserve raw slices (CRLF, indentation, order) of untouched pages across full rewrite validation. */
function serializePreservingUntouched(
  rawPrevious: string,
  pages: readonly MemoryV2Page[],
  changedSlugs: ReadonlySet<string>,
): string {
  if (!rawPrevious || !parseMemoryV2(rawPrevious).ok) return serializeMemoryV2(pages);
  const rawSlices = new Map<string, string>();
  const markerRe = /^<!--\s*PAGE:\s*([^|>\r\n]+?)(?:\s*\|[^\r\n]*)?\s*-->[ \t]*\r?$/gm;
  const found: Array<{ slug: string; start: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = markerRe.exec(rawPrevious)) !== null) {
    found.push({ slug: match[1]!.trim().toLowerCase(), start: match.index });
  }
  if (!found.length) return serializeMemoryV2(pages);
  for (let i = 0; i < found.length; i += 1) {
    const start = found[i]!.start;
    const end = i + 1 < found.length ? found[i + 1]!.start : rawPrevious.length;
    rawSlices.set(found[i]!.slug, rawPrevious.slice(start, end));
  }
  const hasCrlf = rawPrevious.includes("\r\n");
  const eol = hasCrlf ? "\r\n" : "\n";
  // Only splice raw slices when at least one untouched page has raw bytes differing from canonical format
  // (e.g., CRLF, leading indentation, or non-canonical order) so canonical documents remain byte-identical.
  const prevSlugs = found.map((item) => item.slug);
  const nextSlugs = pages.map((page) => page.slug);
  const sameNonCanonicalOrder =
    nextSlugs.length === prevSlugs.length &&
    nextSlugs.every((slug, idx) => slug === prevSlugs[idx]);
  if (!hasCrlf && sameNonCanonicalOrder && changedSlugs.size === pages.length) {
    return serializeMemoryV2(pages);
  }
  const needsRawPreservation =
    hasCrlf ||
    !sameNonCanonicalOrder ||
    pages.some((page) => !changedSlugs.has(page.slug) && rawSlices.has(page.slug) && rawSlices.get(page.slug) !== `${serializeMemoryV2([page])}`);
  if (!needsRawPreservation) return serializeMemoryV2(pages);
  const chunks: string[] = [];
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i]!;
    const isLast = i === pages.length - 1;
    const raw = !changedSlugs.has(page.slug) ? rawSlices.get(page.slug) : undefined;
    if (raw !== undefined) {
      chunks.push(!isLast && !raw.endsWith("\n") && !raw.endsWith("\r") ? `${raw}${eol}${eol}` : raw);
    } else {
      const rendered = serializeMemoryV2([page]).trimEnd().replace(/\n/g, eol);
      chunks.push(`${rendered}${isLast ? eol : `${eol}${eol}`}`);
    }
  }
  return chunks.join("");
}

/**
 * Remove matching bullet or standalone prose lines (and indented continuations) across a v2 document
 * or a single named page (such as `feed`), keeping page markers and structure intact.
 */
export function stripMemoryV2MatchingLines(
  markdown: string,
  shouldStrip: (statement: string) => boolean,
  options?: { onlySlug?: string },
): { markdown: string; removedCount: number } {
  if (!isMemoryV2Markdown(markdown)) return { markdown, removedCount: 0 };
  const parsed = parseMemoryV2(repairMemoryV2(markdown));
  if (!parsed.ok) return { markdown, removedCount: 0 };
  let removedCount = 0;
  const touchedSlugs = new Set<string>();
  const pages = parsed.pages.map((page) => {
    if (options?.onlySlug && page.slug !== options.onlySlug) return page;
    const lines = page.body.split("\n");
    const kept: string[] = [];
    let skipIndent = false;
    for (const line of lines) {
      const bullet = /^\s*[-*+]\s+(\S.*)$/.exec(line);
      if (bullet) {
        if (shouldStrip(bullet[1]!.trim())) {
          removedCount += 1;
          skipIndent = true;
          continue;
        }
        skipIndent = false;
        kept.push(line);
        continue;
      }
      if (skipIndent && /^[ \t]+\S/.test(line)) {
        continue;
      }
      skipIndent = false;
      const trimmed = line.trim();
      if (trimmed && !/^(?:#|<!--|```|~~~)/.test(trimmed) && shouldStrip(trimmed)) {
        removedCount += 1;
        continue;
      }
      kept.push(line);
    }
    if (kept.length === lines.length) return page;
    touchedSlugs.add(page.slug);
    return { ...page, body: kept.join("\n").trim() };
  });
  return removedCount > 0
    ? { markdown: serializePreservingUntouched(markdown, pages, touchedSlugs), removedCount }
    : { markdown, removedCount: 0 };
}
