"use client";

import { useEffect, useMemo, useState } from "react";
import { peekFilesWikiOverviewCache } from "./files-cache";
import { FilesService, type FileEntry, type WikiSummaryPage } from "./service";

export type RecentItem =
  | { kind: "file"; key: string; updatedAt: number; entry: FileEntry }
  | { kind: "wiki"; key: string; updatedAt: number; page: WikiSummaryPage };

const LIMIT = 6;

/**
 * Recent files plus recently updated wiki pages for the first screen.
 * Own agent: one GET files/recent across folders. Shared hosting: only what
 * the screen already loaded, so nothing extra is fetched or decrypted.
 */
export function useFilesRecent({
  hosting,
  owner,
  entries,
  enabled,
  includeWiki = true,
}: {
  hosting: "pod" | "shared" | null;
  owner: string | null | undefined;
  entries: FileEntry[];
  enabled: boolean;
  /** Only classic memory still has separate wiki pages. */
  includeWiki?: boolean;
}): RecentItem[] {
  const [podRecent, setPodRecent] = useState<FileEntry[]>([]);

  useEffect(() => {
    if (!enabled || hosting !== "pod") return;
    const controller = new AbortController();
    // Older agents have no recent route: an error simply leaves the list empty.
    void Promise.resolve()
      .then(() => FilesService.recent(controller.signal))
      .then(setPodRecent)
      .catch(() => undefined);
    return () => controller.abort();
  }, [enabled, hosting]);

  return useMemo(() => {
    if (!enabled || !owner) return [];
    const files =
      hosting === "pod"
        ? podRecent
        : entries.filter((entry) => entry.kind === "file" && entry.state === "ready");
    const pages = includeWiki ? (peekFilesWikiOverviewCache(owner)?.pages ?? []) : [];
    const items: RecentItem[] = [
      ...files.map((entry) => ({
        kind: "file" as const,
        key: `file:${entry.id}`,
        updatedAt: Number(entry.updatedAt) || 0,
        entry,
      })),
      ...pages.map((page) => ({
        kind: "wiki" as const,
        key: `wiki:${page.pageId}`,
        updatedAt: Number(page.updatedAt) || 0,
        page,
      })),
    ];
    return items.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, LIMIT);
  }, [enabled, entries, hosting, includeWiki, owner, podRecent]);
}
