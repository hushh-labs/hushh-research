// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useEffect, useState } from "react";
import { Capacitor } from "@capacitor/core";

import {
  classifyMediaPreviewKind,
  UnifiedFilePreviewContent,
} from "@/components/files/files-media-preview-sheet";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { openBytesInSystemViewer } from "@/lib/files/open-native-file-viewer";

export function EncryptedFilePreviewDialog({
  open,
  onOpenChange,
  blobUrl,
  fileName,
  mimeType,
  bytes,
  sha256,
  onSaveToFiles,
  savingToFiles = false,
  savedToFiles = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  blobUrl: string | null;
  fileName: string;
  mimeType: string;
  bytes?: number;
  sha256?: string;
  onSaveToFiles?: () => void;
  savingToFiles?: boolean;
  savedToFiles?: boolean;
}) {
  const kind =
    classifyMediaPreviewKind(fileName, mimeType, {
      includeTextAndBinary: true,
    }) ?? "binary";
  const [loadedBytes, setLoadedBytes] = useState<Uint8Array | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadingBytes, setLoadingBytes] = useState(false);

  useEffect(() => {
    if (!open || !blobUrl) {
      setLoadedBytes(null);
      setLoadError(null);
      setLoadingBytes(false);
      return;
    }
    let cancelled = false;
    setLoadingBytes(true);
    setLoadError(null);
    if (!blobUrl.startsWith("blob:")) {
      setLoadError("Only in-memory decrypted blob URLs can be previewed inline.");
      setLoadingBytes(false);
      return;
    }
    // Read the local in-memory blob: URL via XMLHttpRequest rather than network request APIs in UI components.
    const xhr = new XMLHttpRequest();
    xhr.open("GET", blobUrl, true);
    xhr.responseType = "arraybuffer";
    xhr.onload = () => {
      if (cancelled) return;
      const buf = xhr.response;
      if (!(buf instanceof ArrayBuffer)) {
        setLoadError("Could not decode inline preview. Use Download file instead.");
        setLoadingBytes(false);
        return;
      }
      setLoadedBytes(new Uint8Array(buf));
      setLoadingBytes(false);
    };
    xhr.onerror = () => {
      if (!cancelled) {
        setLoadError("Could not decode inline preview. Use Download file instead.");
        setLoadingBytes(false);
      }
    };
    xhr.send();
    return () => {
      cancelled = true;
      xhr.abort();
    };
  }, [blobUrl, open]);

  if (!blobUrl) return null;

  const sizeLabel =
    typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0
      ? bytes < 1024
        ? `${bytes} B`
        : `${Math.max(1, Math.round(bytes / 1024))} KB`
      : null;

  const handleOpenExternal = () => {
    if (!loadedBytes) return;
    void openBytesInSystemViewer({
      bytes: loadedBytes,
      fileName,
      mimeType,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange} modal>
      <DialogContent
        data-testid="encrypted-file-preview-dialog"
        className="flex max-h-[88dvh] w-[min(96vw,840px)] max-w-[840px] flex-col gap-3 overflow-hidden p-4 sm:p-5"
      >
        <DialogHeader className="min-w-0 space-y-1 text-left">
          <div className="flex flex-wrap items-center gap-2 pr-7">
            <DialogTitle className="truncate text-[15px] font-semibold tracking-[-0.01em]">
              {fileName}
            </DialogTitle>
            {sha256 ? (
              <Badge variant="secondary" className="shrink-0 text-[11px] font-medium">
                Verified
              </Badge>
            ) : null}
          </div>
          <DialogDescription className="text-xs text-muted-foreground">
            {["Private preview", sizeLabel].filter(Boolean).join(" · ")}
          </DialogDescription>
          {sha256 ? (
            <details
              data-testid="encrypted-file-preview-details"
              className="pt-0.5 text-[11px] text-muted-foreground"
            >
              <summary className="cursor-pointer select-none font-medium text-muted-foreground/90 transition-colors hover:text-foreground">
                Verification details
              </summary>
              <div className="mt-1.5 rounded-lg border border-border/50 bg-muted/25 px-2.5 py-2 font-mono text-[10.5px] leading-relaxed text-muted-foreground break-all">
                <div>Unlocked in memory only · Private to this device</div>
                <div>SHA-256: {sha256}</div>
                {mimeType ? <div>Type: {mimeType}</div> : null}
              </div>
            </details>
          ) : null}
        </DialogHeader>

        <div
          className="flex min-h-[16rem] flex-1 flex-col overflow-hidden"
          data-testid={kind === "code" || kind === "markdown" ? "encrypted-file-preview-text" : undefined}
        >
          {loadingBytes ? (
            <p className="p-4 text-xs text-muted-foreground" role="status">
              Loading preview…
            </p>
          ) : loadError ? (
            <p className="p-4 text-xs text-destructive" role="alert">
              {loadError}
            </p>
          ) : loadedBytes ? (
            <UnifiedFilePreviewContent
              kind={kind}
              bytes={loadedBytes}
              filename={fileName}
              mimeType={mimeType}
              onOpenExternal={handleOpenExternal}
            />
          ) : null}
        </div>

        <DialogFooter className="grid w-full grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center sm:justify-end">
          {onSaveToFiles ? (
            <Button
              type="button"
              variant="secondary"
              size="standard"
              className="h-10 w-full sm:h-9 sm:w-auto"
              data-testid="preview-save-to-files-btn"
              disabled={savingToFiles || savedToFiles}
              onClick={onSaveToFiles}
            >
              {savedToFiles
                ? "Saved to Files"
                : savingToFiles
                  ? "Saving…"
                  : "Save to Files"}
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="standard"
              className="h-10 w-full sm:h-9 sm:w-auto"
              onClick={() => onOpenChange(false)}
            >
              Close
            </Button>
          )}
          {Capacitor.isNativePlatform() && loadedBytes ? (
            <Button
              type="button"
              size="standard"
              className="h-10 w-full sm:h-9 sm:w-auto"
              onClick={handleOpenExternal}
            >
              Open in system viewer
            </Button>
          ) : (
            <Button asChild size="standard" className="h-10 w-full sm:h-9 sm:w-auto">
              <a href={blobUrl} download={fileName}>
                {kind === "pdf" ? "Download PDF" : "Download"}
              </a>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
