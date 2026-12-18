/**
 * The owner's memory screen over the single paged memory.md (Hussh Shared).
 * Pure page helpers plus the few owner actions: ask One to edit, import,
 * restore a version and download.
 */
import { ownerChatMemory } from "@/lib/agent/chat-memory-owner";
import { clearAgentPkmContext } from "@/lib/agent/agent-pkm-memory";
import { clearCoreAgentMarkdownCache, syncStyleFromMemoryV2 } from "@/lib/pkm/agent-core-markdown-files";
import { loadMarkdownMemory, replaceMarkdownMemoryDocument } from "@/lib/pkm/markdown-memory";
import {
  isMemoryV2CorePage, isMemoryV2Markdown, parseMemoryV2, repairMemoryV2, todayIso,
  type MemoryV2Page, type MemoryV2Revision,
} from "@/lib/pkm/memory-v2";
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

/** First line of real text, for the row preview. */
export function memoryPagePreview(page: Pick<MemoryV2Page, "body">): string {
  const line = page.body.split("\n").find((text) => text.trim() && !/^\s*(#|<!--|```|---)/.test(text)) ?? "";
  return line.replace(/^\s*(?:[-*+]|\d+\.|>)\s+/, "").replace(/(\*\*|__|`)/g, "").trim();
}

export type MemorySearchLine = { number: number; text: string; ranges: Array<[number, number]> };
export type MemorySearchResult = { page: MemoryV2Page; lines: MemorySearchLine[]; matches: number };

/** Literal, case-insensitive search: exactly what was typed, line by line. */
export function searchMemoryPages(pages: readonly MemoryV2Page[], query: string): MemorySearchResult[] {
  const needle = query.trim();
  if (!needle) return [];
  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  return pages.flatMap((page) => {
    const lines = page.body.split("\n").flatMap((text, index) => {
      const ranges = [...text.matchAll(pattern)].map((hit): [number, number] => [hit.index, hit.index + hit[0].length]);
      return ranges.length ? [{ number: index + 1, text, ranges }] : [];
    });
    const matches = lines.reduce((total, line) => total + line.ranges.length, 0);
    const named = [...memoryPageFilename(page).matchAll(pattern)].length > 0;
    return matches || named ? [{ page, lines, matches }] : [];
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
  empty_instruction: "Write what you want One to change first.",
  instruction_too_long: "That is too long for one update. Split it and try again.",
  too_many_pages: "Your memory already has 30 pages. Ask One to merge or remove some first.",
  conflict: "Your memory changed at the same time. Try again.",
  unsupported_memory_format: "This isn't available for your account.",
};

const pageNames = (slugs: readonly string[]) => slugs.map((slug) => `${slug}.md`).join(", ");

/**
 * Edit memory box and .md import: the same LLM update, safety check and
 * encrypted save as chat, with no chat reply. Returns the line to show.
 */
export async function updateMemoryWithOne(params: MemoryAccess & {
  mode: "edit" | "import";
  text: string;
  readToken: () => string | null;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; message: string }> {
  const result = await ownerChatMemory({
    userId: params.userId, vaultKey: params.vaultKey, vaultEpoch: snapshotVaultSessionEpoch(),
    token: params.vaultOwnerToken, readToken: params.readToken,
  }).applyOwnerInstruction({ mode: params.mode, text: params.text, signal: params.signal });
  if (!result.ok) {
    return { ok: false, message: FAILURES[result.reason.split(":")[0]!] ??
      "One couldn't make that change safely, so nothing was changed. Try again or word it differently." };
  }
  clearAgentPkmContext(params.userId, { preserveMarkdown: true });
  clearCoreAgentMarkdownCache(params.userId);
  const kept = result.restoredPages.length
    ? ` ${pageNames(result.restoredPages)} ${result.restoredPages.length === 1 ? "was" : "were"} left as written. To change it, say exactly what to change or edit the page.`
    : "";
  if (!result.changedPages.length) return { ok: !kept, message: kept ? `Nothing was changed.${kept}` : "Nothing needed changing." };
  return { ok: true, message: `Memory updated: ${pageNames(result.changedPages)}.${kept}` };
}

/** Put an earlier version back. The version it replaces joins the history, so this can be undone. */
export async function restoreMemoryRevision(
  params: MemoryAccess & { revision: MemoryV2Revision },
): Promise<{ success: boolean; message?: string }> {
  const access = { userId: params.userId, vaultKey: params.vaultKey, vaultOwnerToken: params.vaultOwnerToken };
  const epoch = snapshotVaultSessionEpoch();
  const current = await loadMarkdownMemory({ ...access, forceRefresh: true });
  if (!current) return { success: false, message: "Unlock your vault to restore a version." };
  const saved = await replaceMarkdownMemoryDocument({
    ...access, markdown: params.revision.markdown, expectedMarkdown: current.markdown,
    expectedPersisted: current.persisted, revisionReason: "restore",
    beforeEffect: async () => {
      if (!isVaultSessionEpochCurrent(epoch)) throw new DOMException("Vault locked before restore", "AbortError");
    },
  });
  if (!saved.success) return saved;
  await syncStyleFromMemoryV2({ ...access, previousMarkdown: current.markdown, markdown: params.revision.markdown,
    changedPages: ["identity", "soul"] });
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
