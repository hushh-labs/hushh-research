"use client";

import { FileText } from "@/components/icons";
import type { FileEntry, FilesSearchHit } from "@/lib/files/service";

/** Matches the current folder list does not already show, with the line that matched. */
export function FilesSearchResults({
  hits,
  shownIds,
  onOpen,
}: {
  hits: FilesSearchHit[];
  shownIds: ReadonlySet<string>;
  onOpen: (entry: FileEntry) => void;
}) {
  const extra = hits.filter((hit) => hit.matchedLine || !shownIds.has(hit.id));
  if (!extra.length) return null;
  return (
    <div className="bg-foreground/[0.015]" data-testid="files-search-results">
      <div className="px-3.5 py-2 text-[11px] font-semibold uppercase tracking-[0.04em] text-muted-foreground sm:px-4">
        Found in your files
      </div>
      {extra.map((hit) => (
        <button
          key={`search-hit:${hit.id}`}
          type="button"
          className="flex w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-foreground/[0.03] sm:px-4"
          onClick={() => onOpen(hit)}
        >
          <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-foreground/[0.05] text-muted-foreground">
            <FileText className="size-4" aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1">
            <span
              data-one-type-role="label"
              className="block truncate text-one-label font-medium text-foreground"
            >
              {hit.name}
            </span>
            <span
              data-one-type-role="caption"
              className="block truncate text-one-caption text-muted-foreground"
            >
              {hit.matchedLine ?? hit.path ?? ""}
            </span>
          </span>
        </button>
      ))}
    </div>
  );
}
