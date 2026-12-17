"use client";

import { BookOpen, FileText } from "@/components/icons";
import type { FileEntry, WikiSummaryPage } from "@/lib/files/service";
import type { RecentItem } from "@/lib/files/use-files-recent";

export function FilesRecent({
  items,
  onOpenFile,
  onOpenWiki,
}: {
  items: RecentItem[];
  onOpenFile: (entry: FileEntry) => void;
  onOpenWiki: (page: WikiSummaryPage) => void;
}) {
  if (!items.length) return null;
  return (
    <section aria-label="Recent" data-testid="files-recent" className="bg-foreground/[0.015]">
      <div className="px-3.5 py-2 text-[11px] font-semibold uppercase tracking-[0.04em] text-muted-foreground sm:px-4">
        Recent
      </div>
      {items.map((item) => {
        const wiki = item.kind === "wiki";
        const title = wiki ? item.page.title : item.entry.name;
        return (
          <button
            key={item.key}
            type="button"
            className="flex w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-foreground/[0.03] sm:px-4"
            onClick={() => (wiki ? onOpenWiki(item.page) : onOpenFile(item.entry))}
          >
            <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-foreground/[0.05] text-muted-foreground">
              {wiki ? (
                <BookOpen className="size-4" aria-hidden="true" />
              ) : (
                <FileText className="size-4" aria-hidden="true" />
              )}
            </span>
            <span
              data-one-type-role="label"
              className="min-w-0 flex-1 truncate text-one-label font-medium text-foreground"
            >
              {title}
            </span>
            {wiki ? (
              <span
                data-one-type-role="caption"
                className="shrink-0 rounded-full bg-[color:var(--app-accent-tint)] px-2 py-0.5 text-one-caption text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]"
              >
                Wiki page
              </span>
            ) : null}
          </button>
        );
      })}
    </section>
  );
}
