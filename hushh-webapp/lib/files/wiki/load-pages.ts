import {
  hydrateFilesWikiPageFromEncryptedCache,
  peekFilesWikiPageCache,
} from "@/lib/files/files-cache";
import {
  FilesService,
  type WikiPageDetail,
  type WikiSummaryPage,
} from "@/lib/files/service";

const CONCURRENCY = 4;

/** Reads the full text of every listed page, reusing copies that are still current. */
export async function loadWikiPages(input: {
  ownerId: string;
  vaultKey: string | null;
  pages: readonly WikiSummaryPage[];
  known?: ReadonlyMap<string, WikiPageDetail>;
  /** Offline: use whatever copy this device holds. */
  cachedOnly?: boolean;
  signal?: AbortSignal;
  onPage?: (page: WikiPageDetail) => void;
}): Promise<{ pages: Map<string, WikiPageDetail>; failed: number }> {
  const loaded = new Map<string, WikiPageDetail>();
  const queue = [...input.pages];
  let failed = 0;
  const worker = async () => {
    for (let summary = queue.shift(); summary; summary = queue.shift()) {
      input.signal?.throwIfAborted();
      const current = (page: WikiPageDetail | null | undefined) =>
        page && (input.cachedOnly || page.revision >= summary!.revision) ? page : null;
      try {
        const page =
          current(input.known?.get(summary.pageId)) ??
          current(peekFilesWikiPageCache(input.ownerId, summary.pageId)) ??
          current(
            await hydrateFilesWikiPageFromEncryptedCache(
              input.ownerId,
              input.vaultKey,
              summary.pageId,
            ).catch(() => null),
          ) ??
          (input.cachedOnly
            ? null
            : await FilesService.wikiPage(summary.pageId, input.signal));
        input.signal?.throwIfAborted();
        if (!page) {
          failed += 1;
          continue;
        }
        loaded.set(summary.pageId, page);
        input.onPage?.(page);
      } catch {
        input.signal?.throwIfAborted();
        failed += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return { pages: loaded, failed };
}
