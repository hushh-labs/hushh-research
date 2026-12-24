"use client";

import { useEffect, useMemo, useState } from "react";
import { peekFilesTextCache } from "./files-cache";
import { matchedLine } from "./matched-line";
import { FilesService, type FileEntry, type FilesSearchHit } from "./service";

const DEBOUNCE_MS = 300;

/**
 * Words-inside-files search for the Files screen.
 * Own agent: asks the agent, which runs the same scanner chat uses.
 * Shared hosting: never fetches or decrypts anything new; it only scans text
 * already open on this device for the loaded entries.
 */
export function useFilesContentSearch({
  query,
  hosting,
  owner,
  entries,
  enabled,
}: {
  query: string;
  hosting: "pod" | "shared" | null;
  owner: string | null | undefined;
  entries: FileEntry[];
  enabled: boolean;
}): FilesSearchHit[] {
  const clean = query.trim();
  const [podHits, setPodHits] = useState<{ query: string; hits: FilesSearchHit[] }>({
    query: "",
    hits: [],
  });

  useEffect(() => {
    if (!enabled || hosting !== "pod" || clean.length < 2) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void Promise.resolve()
        .then(() => FilesService.search(clean, controller.signal))
        .then((hits) => setPodHits({ query: clean, hits }))
        .catch(() => undefined);
    }, DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [clean, enabled, hosting]);

  const deviceHits = useMemo(() => {
    if (!enabled || hosting !== "shared" || !owner || clean.length < 2) return [];
    const hits: FilesSearchHit[] = [];
    for (const entry of entries) {
      if (entry.kind !== "file" || entry.state !== "ready") continue;
      const text = peekFilesTextCache(owner, entry.id, entry.revision);
      const line = text === null ? null : matchedLine(text, clean);
      if (line) hits.push({ ...entry, match: "content", matchedLine: line });
    }
    return hits;
  }, [clean, enabled, entries, hosting, owner]);

  if (!enabled || clean.length < 2) return [];
  if (hosting === "shared") return deviceHits;
  return podHits.query === clean ? podHits.hits : [];
}
