/**
 * "Find older notes": facts saved before memory became pages, from the classic
 * files and the agent's earlier wiki. The owner sees every one before it is
 * added, and the older stores are only read.
 */
import { clearAgentPkmContext } from "@/lib/agent/agent-pkm-memory";
import { FilesService, type WikiPageDetail } from "@/lib/files/service";
import { loadWikiPages } from "@/lib/files/wiki/load-pages";
import { clearCoreAgentMarkdownCache, syncStyleFromMemoryV2 } from "@/lib/pkm/agent-core-markdown-files";
import { loadOlderNotesSource, replaceMarkdownMemoryDocument } from "@/lib/pkm/markdown-memory";
import type { MemoryAccess } from "@/lib/pkm/memory-pages";
import { factKeyOf, mergeOlderNotes, type OlderNotePage } from "@/lib/pkm/memory-v3";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

export type OlderNotesFound = {
  current: string;
  markdown: string;
  added: string[];
  /** False when part of the older wiki could not be read. */
  complete: boolean;
  message: string;
};

/** A page's text without the lines whose fact was withdrawn or replaced. */
export function wikiNote(page: Pick<WikiPageDetail, "title" | "folder" | "body" | "claims">): OlderNotePage {
  const gone = new Set(page.claims.filter((claim) => claim.status !== "active").map((claim) => factKeyOf(claim.statement)));
  const lines = page.body.split("\n").filter((line) => !gone.has(factKeyOf(line.replace(/^\s*[-*+]\s+/, ""))));
  const claims = page.claims.filter((claim) => claim.status === "active").map((claim) => `- ${claim.statement.replace(/\s+/g, " ")}`);
  return { target: "wiki", title: page.title, folder: page.folder, text: [...lines, "", ...claims].join("\n") };
}

async function readWikiNotes(params: MemoryAccess & { signal?: AbortSignal }): Promise<{ notes: OlderNotePage[]; complete: boolean }> {
  try {
    const overview = await FilesService.wikiOverview(params.signal);
    const { pages, failed } = await loadWikiPages({ ownerId: params.userId, vaultKey: params.vaultKey,
      pages: overview.pages, signal: params.signal });
    return { notes: [...pages.values()].map(wikiNote), complete: failed === 0 };
  } catch (error) {
    params.signal?.throwIfAborted();
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    return { notes: [], complete: false };
  }
}

export async function findOlderNotes(params: MemoryAccess & { signal?: AbortSignal }): Promise<OlderNotesFound> {
  const [source, wiki] = await Promise.all([loadOlderNotesSource(params), readWikiNotes(params)]);
  if (!source) throw new Error("OLDER_NOTES_UNAVAILABLE");
  const older: OlderNotePage[] = [
    { target: "identity", title: "identity.md", text: source.classic.identity },
    { target: "soul", title: "soul.md", text: source.classic.soul },
    { target: "memory", title: "memory.md", text: source.classic.memory },
    ...wiki.notes,
  ];
  const { markdown, added, noRoom } = await mergeOlderNotes({ ...source, older });
  const message = [
    added.length ? "These are not in your memory today. Facts you removed are left out." : "No older notes to add.",
    noRoom ? `${noRoom} more did not fit and stay where they are.` : "",
    wiki.complete ? "" : "Your earlier wiki could not be fully read, so there may be more. Try again later.",
  ].filter(Boolean).join(" ");
  return { current: source.current, markdown, added, complete: wiki.complete, message };
}

export async function addOlderNotes(params: MemoryAccess & { found: OlderNotesFound }): Promise<{ ok: boolean; message: string }> {
  const { userId, vaultKey, vaultOwnerToken, found } = params;
  const access = { userId, vaultKey, vaultOwnerToken };
  const epoch = snapshotVaultSessionEpoch();
  const saved = await replaceMarkdownMemoryDocument({ ...access, markdown: found.markdown, expectedMarkdown: found.current,
    expectedPersisted: true, revisionReason: "older_notes",
    beforeEffect: async () => {
      if (!isVaultSessionEpochCurrent(epoch)) throw new DOMException("Vault locked before save", "AbortError");
    } });
  if (!saved.success) return { ok: false, message: "Your memory changed at the same time, so nothing was added. Try again." };
  clearCoreAgentMarkdownCache(userId);
  clearAgentPkmContext(userId, { preserveMarkdown: true });
  await syncStyleFromMemoryV2({ ...access, previousMarkdown: found.current, markdown: found.markdown, changedPages: ["identity", "soul"] });
  return { ok: true, message: `Added ${found.added.length} older ${found.added.length === 1 ? "note" : "notes"}.` };
}
