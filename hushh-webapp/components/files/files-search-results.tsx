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
      <div className="px-4 pb-1 pt-3 text-one-caption font-semibold text-muted-foreground">
        Found in your files
      </div>
      {extra.map((hit) => (
        <button
          key={`search-hit:${hit.id}`}
          type="button"
          className="flex min-h-[60px] w-full items-center gap-3 px-4 py-2 text-left transition-colors hover:bg-foreground/[0.03]"
          onClick={() => onOpen(hit)}
        >
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-foreground/[0.05] text-muted-foreground">
            <FileText className="size-4" aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1">
            <span
              data-one-type-role="label"
              className="block break-words text-one-label font-medium text-foreground"
            >
              {hit.name}
            </span>
            <span
              data-one-type-role="caption"
              className="block break-words text-one-caption text-muted-foreground"
            >
              {hit.matchedLine ?? hit.path ?? ""}
            </span>
          </span>
        </button>
      ))}
    </div>
  );
}
