"use client";

import { Button } from "@/components/ui/button";
import { FILE_LINK_COPY, type FileLinkProblem } from "@/lib/files/file-link";

/**
 * What a Files link (from chat, a notification, or a pasted URL) could not do,
 * and the next step that works. Shares the retry card's shape so the screen
 * keeps one grammar for "something did not open".
 */
export function FilesLinkNotice({
  notice,
  busy,
  onOpenFiles,
  onSearch,
  onRetry,
  onUpload,
}: {
  notice: FileLinkProblem | "upload";
  busy: boolean;
  onOpenFiles: () => void;
  onSearch: () => void;
  onRetry: () => void;
  onUpload: () => void;
}) {
  const copy =
    notice === "upload"
      ? {
          title: "Choose a file to save in Files.",
          detail: "It stays in your private library. One can find it in chat after it saves.",
        }
      : FILE_LINK_COPY[notice];
  return (
    <div
      data-testid="files-link-notice"
      data-notice={notice}
      className="space-y-3 rounded-2xl border border-border/70 bg-[color:var(--app-card-surface-default)] p-4 sm:p-5"
    >
      <div className="space-y-1">
        <p role="status" data-one-type-role="body" className="text-sm font-medium text-foreground">
          {copy.title}
        </p>
        <p data-one-type-role="caption" className="text-xs leading-relaxed text-muted-foreground">
          {copy.detail}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2.5">
        {notice === "upload" ? (
          <>
            <Button size="sm" disabled={busy} onClick={onUpload}>
              Upload
            </Button>
            <Button size="sm" variant="outline" onClick={onOpenFiles}>
              Not now
            </Button>
          </>
        ) : notice === "unavailable" ? (
          <>
            <Button size="sm" disabled={busy} onClick={onRetry}>
              Try again
            </Button>
            <Button size="sm" variant="outline" onClick={onOpenFiles}>
              Open Files
            </Button>
          </>
        ) : (
          <>
            <Button size="sm" onClick={onOpenFiles}>
              Open Files
            </Button>
            <Button size="sm" variant="outline" onClick={onSearch}>
              Search files
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
