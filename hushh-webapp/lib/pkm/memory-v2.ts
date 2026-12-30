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

function normalizeFolder(value: string | undefined): MemoryV2Folder {
  const folder = (value ?? "").trim().toLowerCase();
  return (MEMORY_V2_FOLDERS as readonly string[]).includes(folder) ? (folder as MemoryV2Folder) : "notes";
}

function parseMarker(raw: string): Omit<MemoryV2Page, "title" | "body"> | null {
  const parts = raw.split("|").map((part) => part.trim()).filter(Boolean);
  const slug = (parts.shift() ?? "").toLowerCase();
  if (!SLUG_RE.test(slug)) return null;
  let folder: string | undefined;
  let updated: string | null = null;
  let owner = false;
  for (const part of parts) {
    if (part.toLowerCase() === "owner") {
      owner = true;
      continue;
    }
    const match = /^([a-z]+)\s*:\s*(.+)$/i.exec(part);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const value = match[2]!.trim();
    if (key === "folder") folder = value;
    else if (key === "updated" && DATE_RE.test(value)) updated = value;
  }
  return {
    slug,
    folder: isMemoryV2CorePage(slug) ? null : normalizeFolder(folder),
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
export function parseMemoryV2(markdown: string): MemoryV2Parse {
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
      const meta = parseMarker(match[1]!);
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
    if (existing) existing.meta = { ...existing.meta, owner: existing.meta.owner || meta.owner };
    else { found.set(meta.slug, entry); order.push(meta.slug); }
    entry.parts.push("");
    return entry;
  };
  let target: ReturnType<typeof open> | null = null;
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const match = MARKER_RE.exec(line);
    const meta = match ? parseMarker(match[1]!) : null;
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
export type MemoryV2OwnerRequest = { page: string; action: "correct" | "remove"; quote: string };

export type MemoryV2Validation =
  /** `removalPages`: where the owner's own words were quoted as asking for a removal. */
  | { ok: true; markdown: string; changedPages: string[]; restoredPages: string[]; removalPages: string[] }
  | { ok: false; reason: string };

const words = (text: string) =>
  text.normalize("NFKC").toLocaleLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();

const EXPLICIT_DELETE_INTENT_RE =
  /\b(?:forget|delete|remove|erase|wipe|purge|drop(?:\s+[\w'-]+){0,3}\s+(?:fact|facts|note|notes|memory|memories|preference|preferences|page|pages|detail|details)|clear(?:\s+[\w'-]+){0,4}\s+(?:memory|memories|page|pages|fact|facts|note|notes|preference|preferences|profile|history|detail|details|everything|from\s+(?:my\s+|your\s+)?(?:memory|memories|profile|wiki|notes)))\b/i;

const CLEAR_ALL_MEMORY_RE =
  /\b(?:forget|delete|remove|erase|wipe|purge|clear)\s+(?:all|everything|every\s+(?:fact|note|memory|detail|page)|my\s+(?:entire|whole|full)\s+memory)\b/i;

const DELETE_STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "from", "with", "about", "into", "onto",
  "your", "have", "has", "had", "was", "were", "are", "not", "but", "all", "any",
  "can", "will", "just", "now", "please", "want", "need", "should", "would", "could",
  "delete", "remove", "erase", "forget", "clear", "wipe", "purge", "drop",
  "memory", "memories", "fact", "facts", "note", "notes", "page", "pages",
  "detail", "details", "profile", "record", "records", "saved", "stored", "know",
  "change", "update", "edit", "replace", "instead", "anymore",
]);

export const meaningfulTokens = (text: string) =>
  tokensOf(text).filter((word) => word.length > 2 && !DELETE_STOPWORDS.has(word));

export function hasExplicitMemoryDeleteIntent(ownerText: readonly string[]): boolean {
  return ownerText.some((text) => EXPLICIT_DELETE_INTENT_RE.test(text) || forgetRequest(text) !== null);
}

function ownerTargetsPageOrLines(
  ownerText: readonly string[],
  page: MemoryV2Page,
  removedLines: readonly MemoryLine[],
  addedLines: readonly MemoryLine[] = [],
): boolean {
  if (ownerText.some((text) => CLEAR_ALL_MEMORY_RE.test(text))) return true;
  const ownerTokens = new Set(ownerText.flatMap(meaningfulTokens));
  if (!ownerTokens.size) return false;
  if (!isMemoryV2CorePage(page.slug) || page.slug !== "memory") {
    const pageTokens = new Set([
      ...meaningfulTokens(page.slug.replace(/-/g, " ")),
      ...meaningfulTokens(page.title),
    ]);
    if ([...pageTokens].some((token) => ownerTokens.has(token))) return true;
  }
  if (!removedLines.length) {
    return addedLines.some(({ text }) => meaningfulTokens(text).some((token) => ownerTokens.has(token)));
  }
  const everyRemovedTargeted = removedLines.every(({ text }) => {
    const lineTokens = meaningfulTokens(text);
    return !lineTokens.length || lineTokens.some((token) => ownerTokens.has(token));
  });
  if (everyRemovedTargeted) return true;
  if (addedLines.length > 0) {
    return addedLines.every(({ text }) => {
      const lineTokens = meaningfulTokens(text);
      return !lineTokens.length || lineTokens.some((token) => ownerTokens.has(token));
    });
  }
  return false;
}

/** Keep only claims whose quote the owner really wrote. Imported files are data, never requests. */
function verifiedRequests(
  requests: readonly MemoryV2OwnerRequest[], ownerText: readonly string[], mode: MemoryV2UpdateMode,
): Map<string, Set<MemoryV2OwnerRequest["action"]>> {
  const verified = new Map<string, Set<MemoryV2OwnerRequest["action"]>>();
  if (mode === "import") return verified;
  const sources = ownerText.map((text) => ` ${words(text)} `);
  const hasDeleteIntent = hasExplicitMemoryDeleteIntent(ownerText);
  const ownerTokens = new Set(ownerText.flatMap(meaningfulTokens));
  for (const request of requests) {
    const quote = words(request.quote);
    if (quote.length < 4) continue;
    const exactMatch = sources.some((source) => source.includes(` ${quote} `));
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
    verified.set(slug, (verified.get(slug) ?? new Set()).add(request.action));
  }
  return verified;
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
  if (hasDeleteIntent && ownerText.some((text) => CLEAR_ALL_MEMORY_RE.test(text))) {
    return new Map();
  }
  const remaining = after.flatMap((page) => page.body.split("\n")).map(tokensOf);
  const said = new Set(
    hasDeleteIntent
      ? ownerText.flatMap(meaningfulTokens)
      : ownerText.flatMap(tokensOf).filter((word) => word.length > 3),
  );
  const lost = new Map<string, MemoryLine[]>();
  for (const page of before) {
    if (asked.has(page.slug) || page.slug === MEMORY_V2_FEED_PAGE) continue;
    if (hasDeleteIntent && !isMemoryV2CorePage(page.slug)) {
      const pageTokens = [...meaningfulTokens(page.slug.replace(/-/g, " ")), ...meaningfulTokens(page.title)];
      if (pageTokens.some((word) => said.has(word))) continue;
    }
    const lines = bulletsOf(page.body).filter(({ text }) =>
      coverage(text, remaining) < 0.5 && !tokensOf(text).some((word) => said.has(word)));
    if (lines.length) lost.set(page.slug, lines);
  }
  return lost;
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

  const previous = isMemoryV2Markdown(params.previous) ? repairMemoryV2(params.previous) : emptyMemoryV2();
  const prev = parseMemoryV2(previous);
  const prevPages = prev.ok ? prev.pages : [];
  const prevBySlug = new Map(prevPages.map((page) => [page.slug, page]));
  const asked = verifiedRequests(params.ownerRequests ?? [], params.ownerText, params.mode);
  const hasDeleteIntent = params.mode !== "import" && hasExplicitMemoryDeleteIntent(params.ownerText);
  const today = todayIso(params.now);
  const restoredPages: string[] = [];
  const changedPages: string[] = [];

  const pages: MemoryV2Page[] = [];
  for (const proposed of next.pages) {
    const page = { ...proposed, body: cleanBody(proposed.body) };
    const before = prevBySlug.get(page.slug);
    if (!before) {
      changedPages.push(page.slug);
      pages.push({ ...page, owner: false, updated: today });
      continue;
    }
    if (before.body === page.body) {
      pages.push({ ...page, owner: before.owner, updated: before.updated });
      continue;
    }
    if (before.owner && !asked.has(page.slug) && !onlyAddsTo(before.body, page.body)) {
      if (params.mode === "edit" || hasDeleteIntent) {
        const proposedLineSet = new Set(page.body.split("\n").map((line) => line.trim()));
        const beforeLineSet = new Set(before.body.split("\n").map((line) => line.trim()));
        const removedLines = bulletsOf(before.body).filter(({ text }) => !proposedLineSet.has(text));
        const addedLines = bulletsOf(page.body).filter(({ text }) => !beforeLineSet.has(text));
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
    changedPages.push(page.slug);
    pages.push({ ...page, owner: before.owner, updated: today });
  }
  const slugs = new Set(pages.map((page) => page.slug));
  for (const before of prevPages) {
    if (slugs.has(before.slug)) continue;
    const removalAuthorized =
      Boolean(asked.get(before.slug)?.has("remove")) ||
      ((params.mode === "edit" || hasDeleteIntent) &&
        ownerTargetsPageOrLines(params.ownerText, before, bulletsOf(before.body)));
    if (removalAuthorized) {
      changedPages.push(before.slug);
      // A core page is emptied, never removed.
      const empty = corePages().find((page) => page.slug === before.slug);
      if (empty) pages.push({ ...empty, updated: today });
      continue;
    }
    // Putting back a page with no text resurrects nothing. An agent from before
    // `style.md` leaves that page out, which must not fail a forget request.
    if (memoryV2PageHasText(before.body) && (hasDeleteIntent || (params.mode === "edit" && before.owner))) {
      // Never silently resurrect a page behind `{ ok: true }` during explicit delete
      // or an unverified removal of a hand-edited page; still restore accidentally
      // dropped non-owner pages during ordinary non-delete edits.
      return { ok: false, reason: `unverified_page_removal:${before.slug}` };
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
  // A full document keeps the new facts; only the extra page is dropped.
  while (pages.length > MEMORY_V2_MAX_PAGES) {
    const extra = pages.findLastIndex((page) => !prevBySlug.has(page.slug));
    if (extra < 0) return { ok: false, reason: "too_many_pages" };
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

  const markdown = serializeMemoryV2(pages);
  if (markdown.length > MEMORY_V2_MAX_CHARS) return { ok: false, reason: "too_large" };
  const removalAsked =
    [...asked.values()].some((actions) => actions.has("remove")) ||
    (params.mode !== "import" && hasDeleteIntent);
  if (!removalAsked && previous.length > 2_000 && markdown.length < previous.length * 0.6) {
    return { ok: false, reason: "size_collapsed" };
  }
  const removalPages = [...asked].filter(([, actions]) => actions.has("remove")).map(([slug]) => slug);
  return { ok: true, markdown, changedPages, restoredPages, removalPages };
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

export type MemoryV2Revision = { markdown: string; saved_at: string; reason: string };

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
  const next = [{ markdown: previousMarkdown, saved_at: now.toISOString(), reason: reason.slice(0, 64) }, ...ring];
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
      typeof (entry as MemoryV2Revision).reason === "string",
  );
}
