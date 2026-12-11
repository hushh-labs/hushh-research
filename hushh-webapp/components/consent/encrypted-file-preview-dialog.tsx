// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useEffect, useState } from "react";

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

const MAX_INLINE_TEXT_PREVIEW_BYTES = 512 * 1024;

function classifyPreviewKind(
  fileName: string,
  mimeType: string,
): "text" | "image" | "pdf" | "other" {
  const lowerMime = (mimeType || "").toLowerCase();
  const lowerName = (fileName || "").toLowerCase();
  if (lowerMime.startsWith("image/") || /\.(png|jpe?g|gif|webp|avif)$/i.test(lowerName)) {
    return "image";
  }
  if (lowerMime === "application/pdf" || lowerName.endsWith(".pdf")) {
    return "pdf";
  }
  if (
    lowerMime.startsWith("text/") ||
    lowerMime === "application/json" ||
    lowerMime === "application/xml" ||
    /\.(md|markdown|txt|json|csv|tsv|log|ya?ml|xml)$/i.test(lowerName)
  ) {
    return "text";
  }
  return "other";
}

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
  const kind = classifyPreviewKind(fileName, mimeType);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);
  const [loadingText, setLoadingText] = useState(false);

  useEffect(() => {
    if (!open || !blobUrl || kind !== "text") {
      setTextContent(null);
      setTextError(null);
      setLoadingText(false);
      return;
    }
    let cancelled = false;
    setLoadingText(true);
    setTextError(null);
    if (!blobUrl.startsWith("blob:")) {
      setTextError("Only in-memory decrypted blob URLs can be previewed inline.");
      setLoadingText(false);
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
        setTextError("Could not decode inline preview. Use Download file instead.");
        setLoadingText(false);
        return;
      }
      const truncated = buf.byteLength > MAX_INLINE_TEXT_PREVIEW_BYTES;
      const slice = truncated ? buf.slice(0, MAX_INLINE_TEXT_PREVIEW_BYTES) : buf;
      const decoded = new TextDecoder("utf-8", { fatal: false }).decode(slice);
      setTextContent(
        truncated
          ? `${decoded}\n\n[Preview truncated at 512 KB. Use Download file to view the full file.]`
          : decoded,
      );
      setLoadingText(false);
    };
    xhr.onerror = () => {
      if (!cancelled) {
        setTextError("Could not decode inline preview. Use Download file instead.");
        setLoadingText(false);
      }
    };
    xhr.send();
    return () => {
      cancelled = true;
      xhr.abort();
    };
  }, [blobUrl, kind, open]);

  if (!blobUrl) return null;

  const sizeLabel =
    typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0
      ? bytes < 1024
        ? `${bytes} B`
        : `${Math.max(1, Math.round(bytes / 1024))} KB`
      : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange} modal>
      <DialogContent
        data-testid="encrypted-file-preview-dialog"
        className="flex max-h-[88dvh] w-[min(96vw,720px)] max-w-[720px] flex-col gap-3 overflow-hidden p-4 sm:p-5"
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

        <div className="min-h-0 flex-1 overflow-auto rounded-xl border border-border/70 bg-muted/20">
          {kind === "text" ? (
            loadingText ? (
              <p className="p-4 text-xs text-muted-foreground" role="status">
                Loading preview…
              </p>
            ) : textError ? (
              <p className="p-4 text-xs text-destructive" role="alert">
                {textError}
              </p>
            ) : (
              <pre
                data-testid="encrypted-file-preview-text"
                className="whitespace-pre-wrap break-words p-4 font-mono text-[12.5px] leading-[1.55] text-foreground"
              >
                {textContent ?? ""}
              </pre>
            )
          ) : kind === "image" ? (
            <div className="flex items-center justify-center p-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={blobUrl}
                alt={fileName}
                className="max-h-[60dvh] w-auto max-w-full rounded-lg object-contain"
              />
            </div>
          ) : kind === "pdf" ? (
            <iframe
              src={blobUrl}
              title={fileName}
              className="h-[60dvh] w-full bg-background"
            />
          ) : (
            <p className="p-4 text-xs text-muted-foreground">
              Inline preview is unavailable for this file type. Download the verified file to open it locally.
            </p>
          )}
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
          <Button asChild size="standard" className="h-10 w-full sm:h-9 sm:w-auto">
            <a href={blobUrl} download={fileName}>
              {kind === "pdf" ? "Download PDF" : "Download"}
            </a>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
