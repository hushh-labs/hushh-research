"use client";

/**
 * Owner-directed memory edits from the Personal wiki sidebar.
 *
 * Uses the same steps as chat memory: the same rewrite of memory.md, the same
 * encrypted commit and the same wiki compile. The difference is a stop in the
 * middle: the rewrite becomes a short list of changes first, so a removal or a
 * correction can be shown to the owner before anything is saved. Only the
 * listed changes are applied; the rest of memory.md is left as it was.
 *
 * Confidential Sandbox owners have one paged memory.md and no wiki, so the wiki
 * steps are skipped for them.
 */
import { loadWikiPages } from "@/lib/files/wiki/load-pages";
import { meaningfulWords } from "@/lib/files/wiki/word-search";
import { FilesService, type WikiPageDetail } from "@/lib/files/service";
import {
  loadMarkdownMemory,
  replaceChatMarkdownMemory,
  replaceMarkdownMemoryDocument,
} from "@/lib/pkm/markdown-memory";
import { resolveMemoryFormat } from "@/lib/pkm/memory-format";
import {
  applyPendingMemoryConflictResolution,
  hasExplicitMemoryDeleteIntent,
  isMemoryV2Blank,
  isMemoryV2CorePage,
  isMemoryV2Markdown,
  MEMORY_V2_MAX_PAGES,
  parseMemoryV2,
  readMemoryV2Page,
  refreshStalePendingConflict,
  repairMemoryV2,
  serializeMemoryV2,
  stampMemoryV2,
  validateMemoryV2Rewrite,
  type MemoryV2Page,
  type MemoryV2PendingConflict,
} from "@/lib/pkm/memory-v2";
import { omitCredentialsFromMemory } from "@/lib/pkm/secret-span-guard";
import { rewriteChatMemory } from "./chat-memory-rewrite";
import type { ChatMemoryMessage, ChatMemorySession } from "./chat-memory-runtime";

/** Where a new fact goes in the one paged memory.md. */
type MemoryEditPage = { slug: string; title: string; folder?: string };

export type MemoryEditChange =
  | { kind: "add"; text: string; section: string; page?: MemoryEditPage }
  | { kind: "change"; before: string; text: string; section: string }
  | { kind: "remove"; before: string };

export type MemoryEditExchange = { request: string; reply: string };

export type MemoryEditProposal = {
  /** Pages of the one memory.md kept as the owner wrote them. */
  keptPages?: string[];
  changes: MemoryEditChange[];
  /** Unconfirmed replacements or conflicting alternatives staged for explicit owner confirmation. */
  pendingConflicts?: MemoryV2PendingConflict[];
  /** Number of extra unconfirmed changes left out past the 24-question cap (untouched in memory). */
  pendingOverflowCount?: number;
  /** Wiki files that could not be read, so a fact in them may be missed. */
  uncheckedFiles: number;
  credentialsOmitted: boolean;
  /** The memory held nothing, so a request to forget had nothing to remove. */
  alreadyEmpty?: boolean;
};

export class MemoryEditError extends Error {}

const MAX_DOCUMENT_CHARS = 90_000;
const DEFAULT_SECTION = "Facts";
const CONVERSATION_ID = "personal-wiki-edit";
const HEADING_RE = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/;
const BULLET_RE = /^(\s*(?:[-*+]|\d+[.)])\s+)(.*)$/;

type Fact = { text: string; section: string; page?: MemoryEditPage };
const PAGE_RE = /^<!--\s*PAGE:\s*([a-z0-9-]+)(?:.*?\|\s*folder:\s*([a-z-]+))?/i;

/** One identity for a fact, whether it sits in memory.md or in a wiki file. */
export function memoryFactKey(value: string): string {
  return value
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?;:,]+$/, "")
    .toLowerCase();
}

function headingOf(line: string): string | null {
  return HEADING_RE.exec(line)?.[1]?.trim() ?? null;
}

function factText(line: string): string {
  return (BULLET_RE.exec(line)?.[2] ?? line).trim();
}

function readFacts(markdown: string): Map<string, Fact> {
  const facts = new Map<string, Fact>();
  let section = "";
  let page: MemoryEditPage | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    const marker = PAGE_RE.exec(line);
    if (marker) {
      page = { slug: marker[1]!.toLowerCase(), title: "", ...(marker[2] ? { folder: marker[2].toLowerCase() } : {}) };
      section = "";
      continue;
    }
    const heading = headingOf(line);
    if (heading !== null) {
      if (page && /^\s{0,3}#\s/.test(line)) {
        page.title = heading;
        section = "";
        continue;
      }
      section = /^#\s/.test(line.trim()) && /^(memory(\.md)?|personal memory)$/i.test(heading) ? "" : heading;
      continue;
    }
    const text = factText(line);
    const key = memoryFactKey(text);
    if (key && !facts.has(key)) facts.set(key, { text, section, ...(page ? { page } : {}) });
  }
  return facts;
}

/** Applies only the listed changes; every other line stays exactly as it was. */
export function patchMemoryMarkdown(
  markdown: string,
  changes: readonly MemoryEditChange[],
): string {
  let lines = markdown.replace(/\s+$/, "").split(/\r?\n/);
  if (lines.length === 1 && !lines[0]) lines = [];
  for (const change of changes) {
    if (change.kind !== "add") {
      const key = memoryFactKey(change.before);
      let replaced = false;
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]!;
        if (headingOf(line) !== null || memoryFactKey(line) !== key) continue;
        if (change.kind === "change" && !replaced) {
          replaced = true;
          lines[index] = `${BULLET_RE.exec(line)?.[1] ?? "- "}${change.text}`;
          continue;
        }
        lines.splice(index, 1);
        // A heading left with nothing under it goes with its last fact.
        let start = index - 1;
        while (start >= 0 && !lines[start]!.trim()) start -= 1;
        let end = index;
        while (end < lines.length && !lines[end]!.trim()) end += 1;
        const emptied =
          start >= 0 &&
          /^\s{0,3}#{2,6}\s/.test(lines[start]!) &&
          (end === lines.length || headingOf(lines[end]!) !== null);
        if (emptied) lines.splice(start, end - start);
        index = emptied ? start - 1 : index - 1;
      }
      continue;
    }
    const wanted = change.section.trim().toLowerCase();
    const at = lines.findIndex((line) => headingOf(line)?.toLowerCase() === wanted);
    if (at < 0) {
      if (lines.length) lines.push("");
      lines.push(`## ${change.section}`, `- ${change.text}`);
      continue;
    }
    let end = at + 1;
    while (end < lines.length && headingOf(lines[end]!) === null) end += 1;
    while (end > at + 1 && !lines[end - 1]!.trim()) end -= 1;
    lines.splice(end, 0, `- ${change.text}`);
  }
  const next = lines.join("\n").trimEnd();
  return next ? `${next}\n` : "";
}

/** The same listed changes on the one paged memory.md; every other page stays byte for byte. */
export function patchPagedMemory(markdown: string, changes: readonly MemoryEditChange[]): string {
  const parsed = parseMemoryV2(repairMemoryV2(markdown));
  if (!parsed.ok) throw new MemoryEditError("Your memory couldn't be opened. Try again.");
  let pages = parsed.pages;
  const holds = (page: MemoryV2Page, key: string) =>
    page.body.split("\n").some((line) => headingOf(line) === null && memoryFactKey(line) === key);
  for (const change of changes) {
    if (change.kind === "add") {
      const slug = change.page?.slug ?? "memory";
      if (!pages.some((page) => page.slug === slug)) {
        const title = change.page?.title || slug;
        pages = [...pages, { slug, title, folder: (change.page?.folder ?? "notes") as MemoryV2Page["folder"],
          updated: null, owner: false, body: `# ${title}` }];
      }
      pages = pages.map((page) => page.slug !== slug ? page : { ...page, body: change.section
        ? patchMemoryMarkdown(page.body, [change]).trim() : `${page.body.trimEnd()}\n- ${change.text}` });
      continue;
    }
    const key = memoryFactKey(change.before);
    let replaced = false;
    pages = pages.flatMap((page) => {
      if (!holds(page, key)) return [page];
      const body = patchMemoryMarkdown(page.body, [
        change.kind === "change" && !replaced ? change : { kind: "remove", before: change.before },
      ]).trim();
      replaced = true;
      const empty = !body.split("\n").some((line) => line.trim() && headingOf(line) === null);
      return empty && !isMemoryV2CorePage(page.slug) ? [] : [{ ...page, body }];
    });
  }
  if (pages.length > MEMORY_V2_MAX_PAGES)
    throw new MemoryEditError("Your memory already has 31 pages. Merge or remove some first.");
  return stampMemoryV2(markdown, serializeMemoryV2(pages));
}

function similarity(left: string, right: string): number {
  const a = new Set(meaningfulWords(left));
  const b = new Set(meaningfulWords(right));
  const shared = [...a].filter((word) => b.has(word)).length;
  const total = new Set([...a, ...b]).size;
  return total ? shared / total : 0;
}

/** Turns two versions of the document into the changes an owner can read. */
export function diffMemoryMarkdown(before: string, after: string): MemoryEditChange[] {
  const old = readFacts(before);
  const next = readFacts(after);
  const removed = [...old].filter(([key]) => !next.has(key)).map(([, fact]) => fact);
  const added = [...next].filter(([key]) => !old.has(key)).map(([, fact]) => fact);
  const pairs = removed
    .flatMap((from) => added.map((to) => ({ from, to, score: similarity(from.text, to.text) })))
    .filter(({ from, to, score }) => score >= (from.section === to.section ? 0.2 : 0.4))
    .sort((a, b) => b.score - a.score);
  const matched = new Map<Fact, Fact>();
  const used = new Set<Fact>();
  for (const { from, to } of pairs) {
    if (matched.has(from) || used.has(to)) continue;
    matched.set(from, to);
    used.add(to);
  }
  const changes: MemoryEditChange[] = [];
  for (const from of removed) {
    const to = matched.get(from);
    if (!to) changes.push({ kind: "remove", before: from.text });
    // Same words in a new order or with new punctuation: keep the owner's line.
    else if (similarity(from.text, to.text) < 1)
      changes.push({ kind: "change", before: from.text, text: to.text, section: to.section || DEFAULT_SECTION });
  }
  for (const fact of added) {
    if (!used.has(fact)) changes.push({ kind: "add", text: fact.text, section: fact.section || (fact.page ? "" : DEFAULT_SECTION),
      ...(fact.page ? { page: fact.page } : {}) });
  }
  return changes;
}

/** Facts on a page: its tracked facts plus bullets the owner typed into it. */
function pageFacts(page: WikiPageDetail): string[] {
  const bullets = page.body
    .split(/\r?\n/)
    .filter((line) => BULLET_RE.test(line))
    .map(factText);
  return [
    ...page.claims.filter((claim) => claim.status === "active").map((claim) => claim.statement),
    ...bullets,
  ];
}

async function readWiki(
  session: ChatMemorySession,
  options: { known?: ReadonlyMap<string, WikiPageDetail>; signal?: AbortSignal } = {},
) {
  const overview = await FilesService.wikiOverview(options.signal);
  return loadWikiPages({
    ownerId: session.userId,
    vaultKey: session.vaultKey,
    pages: overview.pages,
    ...options,
  });
}

function assertCurrent(session: ChatMemorySession): void {
  if (session.isCurrent && !session.isCurrent()) {
    throw new DOMException("Memory session changed.", "AbortError");
  }
}

const message = (role: "user" | "assistant", content: string): ChatMemoryMessage => ({
  id: crypto.randomUUID(),
  conversationId: CONVERSATION_ID,
  role,
  content,
});

/** Sandbox owners: the one memory.md is everything there is to read and to change. */
async function proposePagedEdit(
  { session, signal, previous, request: raw }: Parameters<typeof proposeMemoryEdit>[0],
  request: string,
  memory: Awaited<ReturnType<typeof loadMarkdownMemory>>,
): Promise<MemoryEditProposal> {
  signal?.throwIfAborted();
  assertCurrent(session);
  if (!memory || !isMemoryV2Markdown(memory.markdown))
    throw new MemoryEditError("Your memory couldn't be opened. Try again.");
  const blank = isMemoryV2Blank(memory.markdown);
  const nothing = (): MemoryEditProposal => ({
    changes: [], uncheckedFiles: 0, credentialsOmitted: request !== raw.trim(), alreadyEmpty: true,
  });
  // Forgetting on an empty memory has nothing to remove: say so instead of asking the model.
  if (blank && hasExplicitMemoryDeleteIntent([request])) return nothing();
  const earlier = previous ? omitCredentialsFromMemory(previous.request) : null;
  const rewritten = await rewriteChatMemory(session, {
    currentMarkdown: memory.markdown,
    messages: [
      ...(previous && earlier ? [message("user", earlier), message("assistant", previous.reply)] : []),
      message("user", request),
    ],
    maxTokens: 24_000,
    signal,
    format: "v2",
    mode: "edit",
  });
  signal?.throwIfAborted();
  assertCurrent(session);
  const verdict = validateMemoryV2Rewrite({
    previous: memory.markdown,
    proposed: omitCredentialsFromMemory(rewritten.markdown),
    mode: "edit",
    ownerText: [...(earlier ? [earlier] : []), request],
    ownerRequests: rewritten.ownerRequests,
  });
  // An empty rewrite of an empty memory changes nothing; it is not an unsafe edit.
  if (!verdict.ok && blank && verdict.reason === "empty_document") return nothing();
  if (!verdict.ok)
    throw new MemoryEditError(verdict.reason === "too_many_pages"
      ? "Your memory already has 31 pages. Merge or remove some first."
      : "I couldn't make that change safely, so nothing changed. Try wording it differently.");
  const mergedConflicts: MemoryV2PendingConflict[] = [
    ...(rewritten.pendingConflicts ?? []),
    ...(verdict.pendingConflicts ?? []),
  ].map((c) => ({ ...c, ownerUserId: c.ownerUserId ?? session.userId }));
  const mergedOverflow = (rewritten.pendingOverflowCount ?? 0) + (verdict.pendingOverflowCount ?? 0);
  return {
    changes: diffMemoryMarkdown(memory.markdown, verdict.markdown),
    ...(mergedConflicts.length > 0 ? { pendingConflicts: mergedConflicts } : {}),
    ...(mergedOverflow > 0 ? { pendingOverflowCount: mergedOverflow } : {}),
    uncheckedFiles: 0,
    credentialsOmitted: request !== raw.trim(),
    keptPages: verdict.restoredPages,
  };
}

/** Works out what would change. Saves nothing. */
export async function proposeMemoryEdit(input: {
  session: ChatMemorySession;
  request: string;
  previous?: MemoryEditExchange | null;
  signal?: AbortSignal;
}): Promise<MemoryEditProposal> {
  const { session, signal } = input;
  const request = omitCredentialsFromMemory(input.request).trim();
  const loading = loadMarkdownMemory({ ...session, forceRefresh: true });
  if (await resolveMemoryFormat(session.userId) === "v2") return proposePagedEdit(input, request, await loading);
  const [memory, wiki] = await Promise.all([loading, readWiki(session, { signal })]);
  signal?.throwIfAborted();
  assertCurrent(session);
  if (!memory) throw new MemoryEditError("Your memory couldn't be opened. Try again.");

  // Wiki files can hold facts memory.md does not (an imported archive, say).
  // Show them to the rewrite too, closest to the request first.
  const known = readFacts(memory.markdown);
  const extras: Array<MemoryEditChange & { kind: "add" }> = [];
  for (const page of wiki.pages.values()) {
    for (const raw of pageFacts(page)) {
      const text = omitCredentialsFromMemory(raw).replace(/\s+/g, " ").trim();
      const key = memoryFactKey(text);
      if (!key || known.has(key)) continue;
      known.set(key, { text, section: page.title });
      extras.push({ kind: "add", text, section: page.title || DEFAULT_SECTION });
    }
  }
  const asked = new Set(meaningfulWords(request));
  const overlap = (text: string) => meaningfulWords(text).filter((word) => asked.has(word)).length;
  let room = MAX_DOCUMENT_CHARS - memory.markdown.length;
  const included = [...extras]
    .sort((a, b) => overlap(b.text) - overlap(a.text))
    .filter((fact) => {
      room -= fact.text.length + fact.section.length + 8;
      return room > 0;
    });
  const current = patchMemoryMarkdown(memory.markdown, included);

  const rewritten = await rewriteChatMemory(session, {
    currentMarkdown: current,
    messages: [
      ...(input.previous
        ? [
            message("user", omitCredentialsFromMemory(input.previous.request)),
            message("assistant", input.previous.reply),
          ]
        : []),
      message(
        "user",
        `Edit my memory as I ask below. Change only what I ask for and keep every other line exactly as it is, word for word. Write each new fact as its own bullet under the best matching heading.\n\nMy request: ${request}`,
      ),
    ],
    maxTokens: 24_000,
    signal,
  });
  signal?.throwIfAborted();
  assertCurrent(session);
  return {
    changes: diffMemoryMarkdown(current, omitCredentialsFromMemory(rewritten.markdown)),
    uncheckedFiles: wiki.failed,
    credentialsOmitted: request !== input.request.trim(),
  };
}

/** A saved name or style choice on identity.md, soul.md or style.md takes effect in chat too. */
async function afterPagedMemorySaved(session: ChatMemorySession, previousMarkdown: string, markdown: string): Promise<void> {
  const [{ clearCoreAgentMarkdownCache, syncStyleFromMemoryV2 }, { clearAgentPkmContext }] = await Promise.all([
    import("@/lib/pkm/agent-core-markdown-files"),
    import("./agent-pkm-memory"),
  ]);
  clearCoreAgentMarkdownCache(session.userId);
  clearAgentPkmContext(session.userId, { preserveMarkdown: true });
  const { userId, vaultKey, vaultOwnerToken } = session;
  await syncStyleFromMemoryV2({ userId, vaultKey, vaultOwnerToken, previousMarkdown, markdown,
    changedPages: ["identity", "soul", "style"].filter((slug) =>
      readMemoryV2Page(previousMarkdown, slug)?.body !== readMemoryV2Page(markdown, slug)?.body) });
}

/** Commits the listed changes to the encrypted memory.md. `wiki`: the wiki files still need the same changes. */
export async function saveMemoryEdit(
  session: ChatMemorySession,
  changes: readonly MemoryEditChange[],
): Promise<{ wiki: boolean }> {
  const beforeEffect = async () => assertCurrent(session);
  const confirmed = changes.some((change) => change.kind !== "add");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const memory = await loadMarkdownMemory({ ...session, forceRefresh: true });
    assertCurrent(session);
    if (!memory) throw new MemoryEditError("Your memory couldn't be opened. Try again.");
    const present = readFacts(memory.markdown);
    const checkpoint = memory.chatMemoryCheckpoint ?? {
      version: 1 as const,
      editGeneration: 0,
      conversations: {},
      requests: [],
    };
    const paged = isMemoryV2Markdown(memory.markdown);
    const markdown = (paged ? patchPagedMemory : patchMemoryMarkdown)(
      memory.markdown,
      changes.filter((change) => change.kind !== "add" || !present.has(memoryFactKey(change.text))),
    );
    if (markdown.trim() === memory.markdown.trim()) return { wiki: !paged };
    const document = {
      userId: session.userId,
      vaultKey: session.vaultKey,
      vaultOwnerToken: session.vaultOwnerToken,
      markdown,
      expectedMarkdown: memory.markdown,
      expectedPersisted: memory.persisted,
      beforeEffect,
    };
    // A removal is an owner edit: it also withdraws chat messages still waiting
    // to be summarized, so they cannot bring the fact back. An addition must
    // leave those messages waiting.
    const result = confirmed
      ? await replaceMarkdownMemoryDocument(document)
      : await replaceChatMarkdownMemory({
          ...document,
          expectedCheckpoint: checkpoint,
          checkpoint,
          revisionReason: "owner_edit",
          confirmation: { confirmedByUser: true, surface: "web", source: "pkm_memory_edited_button" },
        });
    if (result.success) {
      if (paged) await afterPagedMemorySaved(session, memory.markdown, result.markdown ?? markdown).catch(() => undefined);
      return { wiki: !paged };
    }
    if (!result.conflict) {
      if (result.message?.includes("too long")) {
        throw new MemoryEditError("Your memory is full. Remove something you no longer need, then try again.");
      }
      throw new MemoryEditError("Your latest memories are still saving. Try again in a moment.");
    }
  }
  throw new MemoryEditError("Your memory changed while this was saving. Try again.");
}

export type ResolveMemoryEditConflictResult =
  | { ok: true }
  | {
      ok: false;
      reason: "wrong_owner" | "stale_revision" | "forgotten_statement" | "page_missing";
      refreshed: MemoryV2PendingConflict | null;
    };

/**
 * Resolve a staged Pending conflict from the Memory Edit card strictly bound to its original
 * page slug and `s1:` statement revision hash. Never mutates sibling pages and never reports
 * success on a no-op; returns a refreshed conflict if the target line changed in place.
 */
export async function resolveMemoryEditConflict(
  session: ChatMemorySession,
  conflict: MemoryV2PendingConflict,
): Promise<ResolveMemoryEditConflictResult> {
  const beforeEffect = async () => assertCurrent(session);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const memory = await loadMarkdownMemory({ ...session, forceRefresh: true });
    assertCurrent(session);
    if (!memory) throw new MemoryEditError("Your memory couldn't be opened. Try again.");
    const resolved = applyPendingMemoryConflictResolution({
      currentMarkdown: memory.markdown,
      conflict,
      decision: "replace",
      ownerUserId: session.userId,
    });
    if (!resolved.ok) {
      const refreshed =
        resolved.reason === "stale_revision"
          ? refreshStalePendingConflict({ currentMarkdown: memory.markdown, conflict })
          : null;
      return { ok: false, reason: resolved.reason, refreshed };
    }
    if (resolved.markdown.trim() === memory.markdown.trim()) {
      return { ok: false, reason: "stale_revision", refreshed: null };
    }
    const result = await replaceMarkdownMemoryDocument({
      userId: session.userId,
      vaultKey: session.vaultKey,
      vaultOwnerToken: session.vaultOwnerToken,
      markdown: resolved.markdown,
      expectedMarkdown: memory.markdown,
      expectedPersisted: memory.persisted,
      beforeEffect,
    });
    if (result.success) {
      await afterPagedMemorySaved(session, memory.markdown, result.markdown ?? resolved.markdown).catch(() => undefined);
      return { ok: true };
    }
    if (!result.conflict) {
      if (result.message?.includes("too long")) {
        throw new MemoryEditError("Your memory is full. Remove something you no longer need, then try again.");
      }
      throw new MemoryEditError("Your latest memories are still saving. Try again in a moment.");
    }
  }
  throw new MemoryEditError("Your memory changed while this was saving. Try again.");
}

function rewriteBody(body: string, changes: readonly MemoryEditChange[]): string {
  return body
    .split(/\r?\n/)
    .flatMap((line) => {
      if (headingOf(line) !== null) return [line];
      const change = changes.find(
        (item) => item.kind !== "add" && memoryFactKey(item.before) === memoryFactKey(line),
      );
      if (!change) return [line];
      return change.kind === "change" ? [`${BULLET_RE.exec(line)?.[1] ?? "- "}${change.text}`] : [];
    })
    .join("\n");
}

/**
 * Brings the wiki files in line with the same changes. Safe to run again: a
 * fact already removed is simply no longer found.
 */
export async function applyMemoryEditToWiki(
  session: ChatMemorySession,
  changes: readonly MemoryEditChange[],
): Promise<{ uncheckedFiles: number; unlisted: string[] }> {
  const edits = changes.filter((change) => change.kind !== "add");
  const written = changes.flatMap((change) => (change.kind === "remove" ? [] : [change.text]));
  let wiki = await readWiki(session);
  let uncheckedFiles = wiki.failed;

  if (edits.length) {
    for (const page of wiki.pages.values()) {
      const active = new Set(
        page.claims.filter((claim) => claim.status === "active").map((claim) => memoryFactKey(claim.statement)),
      );
      for (const claim of page.claims) {
        if (claim.status !== "active") continue;
        const edit = edits.find((item) => memoryFactKey(item.before) === memoryFactKey(claim.statement));
        if (!edit) continue;
        assertCurrent(session);
        const replacement =
          edit.kind === "change" && !active.has(memoryFactKey(edit.text)) ? edit.text : undefined;
        await FilesService.wikiForgetClaim({
          pageId: page.pageId,
          claimId: claim.claimId,
          ...(replacement ? { replacementStatement: replacement } : {}),
        });
        if (replacement) active.add(memoryFactKey(replacement));
      }
    }
    wiki = await readWiki(session, { known: wiki.pages });
    uncheckedFiles = Math.max(uncheckedFiles, wiki.failed);
  }

  if (written.length) {
    assertCurrent(session);
    await FilesService.wikiMigrateCohort({ action: "compile_and_verify" });
    wiki = await readWiki(session, { known: wiki.pages });
    uncheckedFiles = Math.max(uncheckedFiles, wiki.failed);
  }

  // Compiling tracks a new fact on its page but leaves the page text alone, and
  // a bullet the owner typed is not tracked at all. Bring the text in line.
  // A fact forgotten earlier is never tracked again, so when the owner asks for
  // it back it goes in as plain text on the page it belongs to.
  const pages = [...wiki.pages.values()];
  const isOnPage = (page: WikiPageDetail, text: string) =>
    pageFacts(page).some((fact) => memoryFactKey(fact) === memoryFactKey(text));
  const unlisted: string[] = [];
  const typed = new Map<string, string[]>();
  for (const change of changes) {
    if (change.kind === "remove" || pages.some((page) => isOnPage(page, change.text))) continue;
    const home =
      pages.find((page) => page.title.trim().toLowerCase() === change.section.trim().toLowerCase()) ??
      pages.find((page) => page.folder === "root");
    if (home) typed.set(home.pageId, [...(typed.get(home.pageId) ?? []), change.text]);
    else unlisted.push(change.text);
  }
  for (const page of pages) {
    const cleaned = rewriteBody(page.body, edits);
    const listed = new Set(cleaned.split(/\r?\n/).map(memoryFactKey));
    const tracked = new Set(
      page.claims.filter((claim) => claim.status === "active").map((claim) => memoryFactKey(claim.statement)),
    );
    const append = [
      ...written.filter((text) => tracked.has(memoryFactKey(text)) && !listed.has(memoryFactKey(text))),
      ...(typed.get(page.pageId) ?? []),
    ];
    const body = [cleaned.trimEnd(), ...append.map((text) => `- ${text}`)].filter(Boolean).join("\n");
    const staleTldr = edits.find((item) => memoryFactKey(item.before) === memoryFactKey(page.tldr));
    const tldr = staleTldr ? (staleTldr.kind === "change" ? staleTldr.text : "") : page.tldr;
    if (body === page.body.trimEnd() && tldr === page.tldr) continue;
    assertCurrent(session);
    await FilesService.wikiSavePage({
      pageId: page.pageId,
      expectedRevision: page.revision,
      title: page.title,
      tldr: tldr.slice(0, 600),
      body,
    });
  }
  return { uncheckedFiles, unlisted };
}
