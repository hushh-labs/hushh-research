// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  Loader2,
  Minus,
  Plus,
  RotateCcw,
  X,
} from "@/components/icons";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import type { FileEntry } from "@/lib/files/service";
import { cn } from "@/lib/utils";

export type MediaPreviewKind = "pdf" | "image" | "video" | "audio" | "csv";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "avif", "bmp"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "ogg", "flac", "aac"]);
const CSV_EXTS = new Set(["csv", "tsv"]);

function fileExtension(filename: string): string {
  const idx = filename.lastIndexOf(".");
  if (idx < 0 || idx === filename.length - 1) return "";
  return filename.slice(idx + 1).toLowerCase();
}

export function classifyMediaPreviewKind(
  filename: string,
  mimeType?: string | null,
): MediaPreviewKind | null {
  const ext = fileExtension(filename);
  const mime = (mimeType ?? "").toLowerCase();
  if (ext === "pdf" || mime === "application/pdf") return "pdf";
  if (IMAGE_EXTS.has(ext) || (mime.startsWith("image/") && mime !== "image/svg+xml")) {
    return "image";
  }
  if (VIDEO_EXTS.has(ext) || mime.startsWith("video/")) return "video";
  if (AUDIO_EXTS.has(ext) || mime.startsWith("audio/")) return "audio";
  if (CSV_EXTS.has(ext) || mime === "text/csv" || mime === "text/tab-separated-values") {
    return "csv";
  }
  return null;
}

function defaultMimeForKind(filename: string, kind: MediaPreviewKind): string {
  const ext = fileExtension(filename);
  if (kind === "pdf") return "application/pdf";
  if (kind === "csv") return ext === "tsv" ? "text/tab-separated-values" : "text/csv";
  if (kind === "image") return ext === "jpg" ? "image/jpeg" : `image/${ext || "png"}`;
  if (kind === "video") return ext === "mov" ? "video/quicktime" : `video/${ext || "mp4"}`;
  return ext === "mp3" ? "audio/mpeg" : `audio/${ext || "mpeg"}`;
}

/** RFC 4180-compatible bounded CSV/TSV parser (zero third-party runtime bloat). */
export function parseDelimitedRows(
  raw: string,
  delimiter: "," | "\t" = ",",
  maxRows = 500,
): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && raw[i + 1] === "\n") i += 1;
      row.push(cell);
      if (row.some((value) => value.length > 0)) {
        rows.push(row);
        if (rows.length >= maxRows) return rows;
      }
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some((value) => value.length > 0) && rows.length < maxRows) {
    rows.push(row);
  }
  return rows;
}

function PdfCanvasPreview({ bytes }: { bytes: Uint8Array }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [pageCount, setPageCount] = useState<number | null>(null);
  const [scale, setScale] = useState(1.1);
  const [rendering, setRendering] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const docRef = useRef<{
    numPages: number;
    getPage: (n: number) => Promise<{
      getViewport: (opts: { scale: number }) => { width: number; height: number };
      render: (opts: {
        canvasContext: CanvasRenderingContext2D;
        canvas: HTMLCanvasElement;
        viewport: { width: number; height: number };
      }) => { promise: Promise<void>; cancel?: () => void };
    }>;
    destroy?: () => Promise<void> | void;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setRendering(true);
    setError(null);
    setPageNumber(1);
    setPageCount(null);

    void (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        if (cancelled) return;
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const task = pdfjs.getDocument({ data: copy, disableWorker: true } as Parameters<
          typeof pdfjs.getDocument
        >[0]);
        const doc = (await task.promise) as unknown as NonNullable<typeof docRef.current>;
        if (cancelled) {
          void doc.destroy?.();
          return;
        }
        docRef.current = doc;
        setPageCount(doc.numPages);
      } catch {
        if (!cancelled) {
          setError("Could not render PDF pages in place. Download the file to view it externally.");
          setRendering(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      const existing = docRef.current;
      docRef.current = null;
      void existing?.destroy?.();
    };
  }, [bytes]);

  useEffect(() => {
    const doc = docRef.current;
    const canvas = canvasRef.current;
    if (!doc || !canvas || !pageCount) return;
    let cancelled = false;
    let cancelRender: (() => void) | undefined;
    setRendering(true);

    void (async () => {
      try {
        const page = await doc.getPage(pageNumber);
        if (cancelled) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale: scale * dpr });
        const context = canvas.getContext("2d");
        if (!context) return;
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
        canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;
        const renderTask = page.render({ canvasContext: context, canvas, viewport });
        cancelRender = renderTask.cancel;
        await renderTask.promise;
        if (!cancelled) setRendering(false);
      } catch {
        if (!cancelled) setRendering(false);
      }
    })();

    return () => {
      cancelled = true;
      cancelRender?.();
    };
  }, [pageCount, pageNumber, scale]);

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed p-8 text-center text-sm text-muted-foreground">
        <FileText className="size-8 opacity-60" aria-hidden="true" />
        <p>{error}</p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-foreground/[0.04] px-3 py-1.5 text-xs">
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 rounded-full"
            aria-label="Previous page"
            disabled={pageNumber <= 1}
            onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
          >
            <ChevronLeft className="size-4" />
          </Button>
          <span className="min-w-[5.5rem] text-center font-medium tabular-nums">
            {pageCount ? `Page ${pageNumber} / ${pageCount}` : "Loading…"}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 rounded-full"
            aria-label="Next page"
            disabled={!pageCount || pageNumber >= pageCount}
            onClick={() => setPageNumber((p) => (pageCount ? Math.min(pageCount, p + 1) : p))}
          >
            <ChevronRight className="size-4" />
          </Button>
        </div>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 rounded-full"
            aria-label="Zoom out"
            disabled={scale <= 0.6}
            onClick={() => setScale((s) => Math.max(0.6, Number((s - 0.2).toFixed(2))))}
          >
            <Minus className="size-3.5" />
          </Button>
          <span className="min-w-[3rem] text-center tabular-nums">
            {Math.round(scale * 100)}%
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 rounded-full"
            aria-label="Zoom in"
            disabled={scale >= 2.6}
            onClick={() => setScale((s) => Math.min(2.6, Number((s + 0.2).toFixed(2))))}
          >
            <Plus className="size-3.5" />
          </Button>
        </div>
      </div>
      <div className="relative flex min-h-[20rem] flex-1 items-start justify-center overflow-auto rounded-2xl border border-[color:var(--app-card-border-standard)] bg-foreground/[0.025] p-3">
        {rendering ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          </div>
        ) : null}
        <canvas
          ref={canvasRef}
          data-testid="files-pdf-canvas"
          className="max-w-full rounded-lg bg-white shadow-sm"
        />
      </div>
    </div>
  );
}

function ImageLightboxPreview({ url, alt }: { url: string; alt: string }) {
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);

  const reset = useCallback(() => {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex items-center justify-end gap-1">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8 rounded-full"
          aria-label="Zoom out image"
          disabled={zoom <= 1}
          onClick={() => {
            const next = Math.max(1, Number((zoom - 0.5).toFixed(2)));
            setZoom(next);
            if (next === 1) setOffset({ x: 0, y: 0 });
          }}
        >
          <Minus className="size-3.5" />
        </Button>
        <span className="min-w-[3rem] text-center text-xs tabular-nums">
          {Math.round(zoom * 100)}%
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8 rounded-full"
          aria-label="Zoom in image"
          disabled={zoom >= 4}
          onClick={() => setZoom((z) => Math.min(4, Number((z + 0.5).toFixed(2))))}
        >
          <Plus className="size-3.5" />
        </Button>
        {zoom > 1 ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 rounded-full"
            aria-label="Reset zoom"
            onClick={reset}
          >
            <RotateCcw className="size-3.5" />
          </Button>
        ) : null}
      </div>
      <div
        className={cn(
          "flex min-h-[20rem] flex-1 items-center justify-center overflow-hidden rounded-2xl border border-[color:var(--app-card-border-standard)] bg-black/[0.03] dark:bg-white/[0.03]",
          zoom > 1 ? "cursor-grab touch-none active:cursor-grabbing" : "cursor-zoom-in",
        )}
        onDoubleClick={() => {
          if (zoom > 1) reset();
          else setZoom(2);
        }}
        onPointerDown={(event) => {
          if (zoom <= 1 || event.button !== 0) return;
          dragRef.current = {
            x: event.clientX,
            y: event.clientY,
            ox: offset.x,
            oy: offset.y,
          };
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!dragRef.current) return;
          setOffset({
            x: dragRef.current.ox + (event.clientX - dragRef.current.x),
            y: dragRef.current.oy + (event.clientY - dragRef.current.y),
          });
        }}
        onPointerUp={() => {
          dragRef.current = null;
        }}
        onPointerCancel={() => {
          dragRef.current = null;
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={url}
          alt={alt}
          draggable={false}
          className="max-h-[70dvh] max-w-full select-none object-contain transform-gpu will-change-transform transition-transform duration-150 ease-[var(--motion-curve-enter,cubic-bezier(0.19,1,0.22,1))]"
          style={{
            transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${zoom})`,
          }}
        />
      </div>
    </div>
  );
}

function CsvTablePreview({ bytes, filename }: { bytes: Uint8Array; filename: string }) {
  const [filter, setFilter] = useState("");
  const delimiter: "," | "\t" = fileExtension(filename) === "tsv" ? "\t" : ",";
  const rows = useMemo(() => {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    return parseDelimitedRows(text, delimiter);
  }, [bytes, delimiter]);
  const header = rows[0] ?? [];
  const body = useMemo(() => {
    const data = rows.slice(1);
    const q = filter.trim().toLowerCase();
    if (!q) return data;
    return data.filter((cells) => cells.some((c) => c.toLowerCase().includes(q)));
  }, [filter, rows]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <input
          type="text"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter rows…"
          aria-label="Filter table rows"
          className="h-9 min-w-0 flex-1 rounded-full border border-[color:var(--app-card-border-standard)] bg-background px-3.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
        />
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {body.length} {body.length === 1 ? "row" : "rows"}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto rounded-2xl border border-[color:var(--app-card-border-standard)]">
        <table className="w-full border-collapse text-left text-xs">
          <thead className="sticky top-0 bg-muted/80 font-semibold text-foreground backdrop-blur-[6px]">
            <tr>
              {header.map((col, idx) => (
                <th key={`h-${idx}`} className="border-b px-3 py-2 whitespace-nowrap">
                  {col || `Column ${idx + 1}`}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-[color:var(--app-separator)]">
            {body.map((cells, rIdx) => (
              <tr key={`r-${rIdx}`} className="hover:bg-foreground/[0.02]">
                {header.map((_, cIdx) => (
                  <td key={`c-${rIdx}-${cIdx}`} className="px-3 py-2 align-top text-foreground/90">
                    {cells[cIdx] ?? ""}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export type FilesMediaPreviewTarget = {
  entry: FileEntry;
  kind: MediaPreviewKind;
  bytes: Uint8Array;
};

export function FilesMediaPreviewSheet({
  target,
  onClose,
  onDownload,
}: {
  target: FilesMediaPreviewTarget | null;
  onClose: () => void;
  onDownload?: (entry: FileEntry) => void;
}) {
  const objectUrl = useMemo(() => {
    if (!target || (target.kind !== "image" && target.kind !== "video" && target.kind !== "audio")) {
      return null;
    }
    const mime = defaultMimeForKind(target.entry.name, target.kind);
    const copy = new Uint8Array(target.bytes.byteLength);
    copy.set(target.bytes);
    return URL.createObjectURL(new Blob([copy], { type: mime }));
  }, [target]);

  useEffect(() => {
    return () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [objectUrl]);

  return (
    <Dialog open={Boolean(target)} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        showCloseButton={false}
        className="flex h-[min(90dvh,52rem)] max-w-4xl flex-col gap-3 overflow-hidden p-4 sm:p-5"
        data-testid="files-media-preview-sheet"
      >
        {target ? (
          <>
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[color:var(--app-separator)] pb-3">
              <div className="min-w-0 flex-1">
                <DialogTitle className="truncate text-[16px] font-semibold leading-5">
                  {target.entry.name}
                </DialogTitle>
                <DialogDescription className="mt-0.5 text-xs text-muted-foreground">
                  {target.kind.toUpperCase()} preview · decrypted in memory
                </DialogDescription>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {onDownload ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-9 rounded-full"
                    aria-label={`Download ${target.entry.name}`}
                    onClick={() => onDownload(target.entry)}
                  >
                    <Download className="size-4" />
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-9 rounded-full"
                  aria-label="Close preview"
                  onClick={onClose}
                >
                  <X className="size-4" />
                </Button>
              </div>
            </div>

            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {target.kind === "pdf" ? (
                <PdfCanvasPreview bytes={target.bytes} />
              ) : target.kind === "image" && objectUrl ? (
                <ImageLightboxPreview url={objectUrl} alt={target.entry.name} />
              ) : target.kind === "video" && objectUrl ? (
                <div className="flex flex-1 items-center justify-center rounded-2xl bg-black">
                  <video
                    src={objectUrl}
                    controls
                    playsInline
                    className="max-h-[72dvh] max-w-full rounded-xl"
                  />
                </div>
              ) : target.kind === "audio" && objectUrl ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-4 rounded-2xl border border-[color:var(--app-card-border-standard)] bg-foreground/[0.02] p-8">
                  <p className="text-sm font-medium text-foreground">{target.entry.name}</p>
                  <audio src={objectUrl} controls className="w-full max-w-md" />
                </div>
              ) : target.kind === "csv" ? (
                <CsvTablePreview bytes={target.bytes} filename={target.entry.name} />
              ) : null}
            </div>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
