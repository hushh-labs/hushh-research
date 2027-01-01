/**
 * The owner's memory screen over the single paged memory.md (Confidential Sandbox owners).
 * Pure page helpers plus the few owner actions: import,
 * restore a version and download.
 */
import { ownerChatMemory } from "@/lib/agent/chat-memory-owner";
import { clearAgentPkmContext } from "@/lib/agent/agent-pkm-memory";
import { clearCoreAgentMarkdownCache, syncStyleFromMemoryV2 } from "@/lib/pkm/agent-core-markdown-files";
import { loadMarkdownMemory, loadMemoryV2Revisions, replaceMarkdownMemoryDocument } from "@/lib/pkm/markdown-memory";
import {
  hasStylePageV2, isMemoryV2CorePage, isMemoryV2Markdown, parseMemoryV2, readMemoryV2Page, repairMemoryV2, serializeMemoryV2, todayIso,
  type MemoryV2Page, type MemoryV2Revision,
} from "@/lib/pkm/memory-v2";
import { searchWords } from "@/lib/files/wiki/word-search";
import { downloadFileBlob } from "@/lib/utils/native-download";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

export const MEMORY_IMPORT_MAX_CHARS = 150_000;

export type MemoryAccess = { userId: string; vaultKey: string; vaultOwnerToken: string };

export function memoryPages(markdown: string | null | undefined): MemoryV2Page[] {
  if (!isMemoryV2Markdown(markdown)) return [];
  const parsed = parseMemoryV2(repairMemoryV2(markdown!));
  return parsed.ok ? parsed.pages : [];
}

export function memoryPageFilename(page: Pick<MemoryV2Page, "slug">): string {
  return `${page.slug}.md`;
}

export function memoryPageSize(page: Pick<MemoryV2Page, "body">): string {
  const bytes = new TextEncoder().encode(page.body).byteLength;
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

export type MemorySearchLine = { number: number; text: string; ranges: Array<[number, number]> };
export type MemorySearchResult = { page: MemoryV2Page; lines: MemorySearchLine[]; matches: number };

/** All terms must occur on the page. Highlight offsets refer to the rendered NFC line. */
export function searchMemoryPages(pages: readonly MemoryV2Page[], query: string): MemorySearchResult[] {
  // searchWords returns only Unicode letters, numbers and combining marks.
  const terms = searchWords(query).map((word) => new RegExp(word, "iu"));
  if (!terms.length) return [];
  return pages.flatMap((page) => {
    const text = [memoryPageFilename(page), page.title, page.folder, page.body].join("\n").normalize("NFC");
    if (!terms.every((term) => term.test(text))) return [];
    const lines = page.body.normalize("NFC").split("\n").flatMap((line, index) => {
      const hits = terms.flatMap((term) => Array.from(line.matchAll(new RegExp(term.source, "giu"))))
        .sort((a, b) => a.index - b.index);
      const ranges: Array<[number, number]> = [];
      for (const hit of hits) {
        const end = hit.index + hit[0].length;
        const previous = ranges.at(-1);
        if (previous && hit.index < previous[1]) previous[1] = Math.max(previous[1], end);
        else ranges.push([hit.index, end]);
      }
      return ranges.length ? [{ number: index + 1, text: line, ranges }] : [];
    });
    return [{ page, lines, matches: lines.reduce((total, line) => total + line.ranges.length, 0) || 1 }];
  });
}

export function groupMemoryPages(pages: readonly MemoryV2Page[]): {
  core: MemoryV2Page[];
  folders: Array<{ folder: string; pages: MemoryV2Page[]; updated: string | null }>;
} {
  const folders = new Map<string, MemoryV2Page[]>();
  for (const page of pages) {
    if (isMemoryV2CorePage(page.slug)) continue;
    const folder = page.folder ?? "notes";
    folders.set(folder, [...(folders.get(folder) ?? []), page]);
  }
  return {
    core: pages.filter((page) => isMemoryV2CorePage(page.slug)),
    folders: [...folders.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([folder, items]) => ({
        folder,
        pages: [...items].sort((a, b) => a.slug.localeCompare(b.slug)),
        updated: items.map((page) => page.updated ?? "").sort().at(-1) || null,
      })),
  };
}

const FAILURES: Record<string, string> = {
  memory_locked: "Unlock your vault to change your memory.",
  MEMORY_SECRET_REFUSED: "Use Vault & Secrets for credentials and cards. Nothing was saved to memory.",
  MEMORY_REMOVED_FACT: "This includes a fact you removed. Edit memory directly to restore it.",
  empty_instruction: "Write what you want One to change first.",
  instruction_too_long: "That is too long for one update. Split it and try again.",
  too_many_pages: "Your memory already has 31 pages. Ask One to merge or remove some first.",
  conflict: "Your memory changed at the same time. Try again.",
  unsupported_memory_format: "This isn't available for your account.",
};

const pageNames = (slugs: readonly string[]) => slugs.map((slug) => `${slug}.md`).join(", ");

/**
 * Edit or upload: the same LLM update, safety check and
 * encrypted save as chat, with no chat reply. Returns the line to show.
 */
export async function updateMemoryWithOne(params: MemoryAccess & {
  mode: "edit" | "import";
  text: string;
  /** The uploaded file's name, kept as the source of what One writes from it. */
  fileName?: string;
  readToken: () => string | null;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; message: string }> {
  const result = await ownerChatMemory({
    userId: params.userId, vaultKey: params.vaultKey, vaultEpoch: snapshotVaultSessionEpoch(),
    token: params.vaultOwnerToken, readToken: params.readToken,
  }).applyOwnerInstruction({ mode: params.mode, text: params.text,
    ...(params.fileName ? { fileName: params.fileName } : {}), signal: params.signal });
  if (!result.ok) {
    return { ok: false, message: FAILURES[result.reason.split(":")[0]!] ??
      "One couldn't make that change safely, so nothing was changed. Try again or word it differently." };
  }
  clearAgentPkmContext(params.userId, { preserveMarkdown: true });
  clearCoreAgentMarkdownCache(params.userId);
  const kept = result.restoredPages.length
    ? ` ${pageNames(result.restoredPages)} ${result.restoredPages.length === 1 ? "was" : "were"} left as written. To change it, say exactly what to change or edit the page.`
    : "";
  if (!result.changedPages.length) return { ok: !kept, message: kept ? `Nothing was changed.${kept}`
    : params.fileName ? `Your memory already has what ${params.fileName} says.` : "Nothing needed changing." };
  return { ok: true, message: params.fileName
    ? `One wrote up ${params.fileName} in ${pageNames(result.changedPages)}.${kept}`
    : `Memory updated: ${pageNames(result.changedPages)}.${kept}` };
}

/** Put an earlier version back. The version it replaces joins the history, so this can be undone. */
export async function restoreMemoryRevision(
  params: MemoryAccess & { revision: MemoryV2Revision },
): Promise<{ success: boolean; message?: string }> {
  const access = { userId: params.userId, vaultKey: params.vaultKey, vaultOwnerToken: params.vaultOwnerToken };
  const epoch = snapshotVaultSessionEpoch();
  const current = await loadMarkdownMemory({ ...access, forceRefresh: true });
  if (!current) return { success: false, message: "Unlock your vault to restore a version." };
  // Resolve the unique persisted revision (by immutable `id` when present, else unique
  // `(saved_at, reason)`) so stale UI bytes from before a Forget can never bypass
  // scrubbed history, and refuse missing or ambiguous matches.
  const liveRevisions = await loadMemoryV2Revisions(access);
  let resolvedRevision: MemoryV2Revision | null = null;
  if (params.revision.id) {
    const byId = liveRevisions.filter((item) => item.id === params.revision.id);
    resolvedRevision = byId.length === 1 ? byId[0]! : null;
  } else {
    const matching = liveRevisions.filter(
      (item) => item.saved_at === params.revision.saved_at && item.reason === params.revision.reason,
    );
    resolvedRevision =
      matching.length === 1
        ? matching[0]!
        : matching.find((item) => item.markdown === params.revision.markdown) ?? null;
  }
  if (!resolvedRevision) {
    return {
      success: false,
      message: "That saved version is no longer available. Reload version history and try again.",
    };
  }
  // A version from before style.md keeps the style page the owner has today.
  const style = readMemoryV2Page(current.markdown, "style");
  const markdown = style && !hasStylePageV2(resolvedRevision.markdown)
    ? serializeMemoryV2([...memoryPages(resolvedRevision.markdown).filter((page) => page.slug !== "style"), style])
    : resolvedRevision.markdown;
  const saved = await replaceMarkdownMemoryDocument({
    ...access, markdown, expectedMarkdown: current.markdown,
    expectedPersisted: current.persisted, revisionReason: "restore",
    beforeEffect: async () => {
      if (!isVaultSessionEpochCurrent(epoch)) throw new DOMException("Vault locked before restore", "AbortError");
    },
  });
  if (!saved.success) return saved;
  const restoredMarkdown = saved.markdown ?? markdown;
  await syncStyleFromMemoryV2({ ...access, previousMarkdown: current.markdown, markdown: restoredMarkdown,
    changedPages: ["identity", "soul", "style"] });
  clearAgentPkmContext(params.userId, { preserveMarkdown: true });
  clearCoreAgentMarkdownCache(params.userId);
  return { success: true };
}

/** The whole memory as one .md file on the owner's device. */
export async function downloadMemoryMarkdown(
  params: MemoryAccess & { isCurrent?: () => boolean },
): Promise<{ saved: boolean; filename: string; pageCount: number }> {
  const epoch = snapshotVaultSessionEpoch();
  const current = () => isVaultSessionEpochCurrent(epoch) && (params.isCurrent?.() ?? true);
  const memory = await loadMarkdownMemory(params);
  if (!memory || !current()) throw new DOMException("Vault locked before download", "AbortError");
  const filename = `hushh-memory-${todayIso()}.md`;
  const blob = new Blob([memory.markdown], { type: "text/markdown;charset=utf-8" });
  const saved = await downloadFileBlob(blob, filename, current);
  return { saved, filename, pageCount: memoryPages(memory.markdown).length };
}
