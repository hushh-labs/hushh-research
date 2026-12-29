// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { AgentMarkdown } from "@/components/agent/agent-markdown";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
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
import { highlightCodeLine } from "@/lib/files/code-syntax-highlight";
import { formatFileDetails } from "@/lib/files/file-details";
import {
  parseDocxPreview,
  parsePptxPreview,
  parseXlsxPreview,
  parseZipPreview,
} from "@/lib/files/ooxml-preview-parser";
import { openBytesInSystemViewer } from "@/lib/files/open-native-file-viewer";
import type { FileEntry } from "@/lib/files/service";
import { morphyToast as toast } from "@hushh/morphy/ui/morphy";
import { SegmentedTabs } from "@hushh/morphy/ui";
import { cn } from "@/lib/utils";

export type MediaPreviewKind =
  | "pdf"
  | "image"
  | "video"
  | "audio"
  | "csv"
  | "docx"
  | "xlsx"
  | "pptx"
  | "zip"
  | "markdown"
  | "code"
  | "binary";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "avif", "bmp"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "ogg", "flac", "aac"]);
const CSV_EXTS = new Set(["csv", "tsv"]);
const MARKDOWN_EXTS = new Set(["md", "markdown", "mdx"]);
const CODE_EXTS = new Set([
  "txt",
  "log",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "xml",
  "html",
  "htm",
  "css",
  "js",
  "jsx",
  "ts",
  "tsx",
  "py",
  "sql",
  "sh",
  "bash",
  "zsh",
  "swift",
  "kt",
  "go",
  "rs",
  "java",
  "toml",
  "ini",
  "conf",
]);

const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;
const MAX_CODE_PREVIEW_LINES = 2000;

function fileExtension(filename: string): string {
  const idx = filename.lastIndexOf(".");
  if (idx < 0 || idx === filename.length - 1) return "";
  return filename.slice(idx + 1).toLowerCase();
}

export function classifyMediaPreviewKind(
  filename: string,
  mimeType?: string | null,
  options?: { includeTextAndBinary?: boolean },
): MediaPreviewKind | null {
  const ext = fileExtension(filename);
  const mime = (mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

  if (ext === "pdf" || mime === "application/pdf") return "pdf";
  const isRawSvg = ext === "svg" || mime === "image/svg+xml";
  if (!isRawSvg && (IMAGE_EXTS.has(ext) || mime.startsWith("image/"))) {
    return "image";
  }
  if (VIDEO_EXTS.has(ext) || mime.startsWith("video/")) return "video";
  if (AUDIO_EXTS.has(ext) || mime.startsWith("audio/")) return "audio";
  if (CSV_EXTS.has(ext) || mime === "text/csv" || mime === "text/tab-separated-values") {
    return "csv";
  }
  if (
    ext === "docx" ||
    mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    return "docx";
  }
  if (
    ext === "xlsx" ||
    mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  ) {
    return "xlsx";
  }
  if (
    ext === "pptx" ||
    mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  ) {
    return "pptx";
  }
  if (ext === "zip" || mime === "application/zip" || mime === "application/x-zip-compressed") {
    return "zip";
  }
  if (!options?.includeTextAndBinary) {
    return null;
  }
  if (MARKDOWN_EXTS.has(ext) || mime === "text/markdown") return "markdown";
  if (
    CODE_EXTS.has(ext) ||
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/yaml" ||
    mime === "application/typescript"
  ) {
    return "code";
  }
  return "binary";
}

function defaultMimeForKind(filename: string, kind: MediaPreviewKind): string {
  const ext = fileExtension(filename);
  if (kind === "pdf") return "application/pdf";
  if (kind === "csv") return ext === "tsv" ? "text/tab-separated-values" : "text/csv";
  if (kind === "image") {
    if (ext === "svg") return "image/svg+xml";
    return ext === "jpg" ? "image/jpeg" : `image/${ext || "png"}`;
  }
  if (kind === "video") return ext === "mov" ? "video/quicktime" : `video/${ext || "mp4"}`;
  if (kind === "audio") return ext === "mp3" ? "audio/mpeg" : `audio/${ext || "mpeg"}`;
  if (kind === "docx") {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }
  if (kind === "xlsx") {
    return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  }
  if (kind === "pptx") {
    return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  }
  if (kind === "zip") return "application/zip";
  if (kind === "markdown") return "text/markdown";
  if (kind === "code") return "text/plain";
  return "application/octet-stream";
}

function formatByteLabel(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${Math.max(0, bytes)} B`;
}

function kindSubtitleLabel(kind: MediaPreviewKind): string {
  switch (kind) {
    case "pdf":
      return "PDF";
    case "image":
      return "Image";
    case "video":
      return "Video";
    case "audio":
      return "Audio";
    case "csv":
      return "Spreadsheet";
    case "docx":
      return "Word document";
    case "xlsx":
      return "Excel workbook";
    case "pptx":
      return "Presentation";
    case "zip":
      return "Archive";
    case "markdown":
      return "Markdown";
    case "code":
      return "Text";
    case "binary":
      return "File";
  }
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

export function PdfCanvasPreview({ bytes }: { bytes: Uint8Array }) {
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
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    // Only the loading task can stop the worker and free the file, and it can also do so while it loads.
    let task: { destroy: () => Promise<void> } | undefined;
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
        pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();
        const loading = pdfjs.getDocument({ data: copy });
        task = loading;
        const doc = (await loading.promise) as unknown as NonNullable<typeof docRef.current>;
        if (cancelled) return;
        docRef.current = doc;
        setPageCount(doc.numPages);
      } catch {
        if (!cancelled) {
          setError("Could not render PDF pages in place. Open externally or download to view.");
          setRendering(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      docRef.current = null;
      void task?.destroy();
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
        // The first size fits the width, so a phone shows the whole page and zooming in makes it wider.
        const room = (canvas.parentElement?.clientWidth ?? 0) - 24;
        const fit = room > 0 ? Math.min(1, room / page.getViewport({ scale: 1.1 }).width) : 1;
        const viewport = page.getViewport({ scale: scale * fit * dpr });
        const context = canvas.getContext("2d");
        if (!context) return;
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
        canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;
        const renderTask = page.render({ canvasContext: context, canvas, viewport });
        cancelRender = () => renderTask.cancel?.();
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
      <div className="relative flex min-h-[18rem] flex-1 items-start overflow-auto rounded-2xl border border-[color:var(--app-card-border-standard)] bg-foreground/[0.025] p-3">
        {rendering ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          </div>
        ) : null}
        <canvas
          ref={canvasRef}
          data-testid="files-pdf-canvas"
          className="mx-auto shrink-0 rounded-lg bg-white shadow-sm"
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
          "flex min-h-[18rem] flex-1 items-center justify-center overflow-hidden rounded-2xl border border-[color:var(--app-card-border-standard)] bg-black/[0.03] dark:bg-white/[0.03]",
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

function DelimitedTableGrid({ rows }: { rows: string[][] }) {
  const [filter, setFilter] = useState("");
  const columnCount = useMemo(
    () => rows.reduce((max, row) => Math.max(max, row.length), 0),
    [rows],
  );
  const header = useMemo(() => {
    const first = rows[0] ?? [];
    return Array.from({ length: Math.max(first.length, columnCount) }, (_, idx) => {
      const value = first[idx]?.trim();
      return value || `Column ${idx + 1}`;
    });
  }, [columnCount, rows]);
  const body = useMemo(() => {
    const data = rows.slice(1);
    const q = filter.trim().toLowerCase();
    if (!q) return data;
    return data.filter((cells) => cells.some((c) => c.toLowerCase().includes(q)));
  }, [filter, rows]);

  if (rows.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center rounded-2xl border border-dashed p-8 text-sm text-muted-foreground">
        This sheet is empty.
      </div>
    );
  }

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
                  {col}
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

function CsvTablePreview({ bytes, filename }: { bytes: Uint8Array; filename: string }) {
  const delimiter: "," | "\t" = fileExtension(filename) === "tsv" ? "\t" : ",";
  const rows = useMemo(() => {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    return parseDelimitedRows(text, delimiter);
  }, [bytes, delimiter]);
  return <DelimitedTableGrid rows={rows} />;
}

function DocxDocumentPreview({ bytes }: { bytes: Uint8Array }) {
  const parsed = useMemo(() => {
    try {
      return { blocks: parseDocxPreview(bytes), error: null as string | null };
    } catch {
      return {
        blocks: [],
        error: "Could not render this Word document inline. Open externally or download to view.",
      };
    }
  }, [bytes]);

  if (parsed.error) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-2xl border border-dashed p-8 text-center text-sm text-muted-foreground">
        <FileText className="size-8 opacity-60" aria-hidden="true" />
        <p>{parsed.error}</p>
      </div>
    );
  }

  return (
    <div
      data-testid="files-docx-preview"
      className="min-h-0 flex-1 overflow-auto rounded-2xl border border-[color:var(--app-card-border-standard)] bg-background p-5 sm:p-7"
    >
      <div className="mx-auto max-w-2xl space-y-3.5 text-sm leading-relaxed text-foreground">
        {parsed.blocks.length === 0 ? (
          <p className="text-muted-foreground">This document contains no visible text.</p>
        ) : (
          parsed.blocks.map((block, idx) => {
            if (block.kind === "heading") {
              if (block.level === 1) {
                return (
                  <h1 key={idx} className="text-xl font-semibold tracking-tight text-foreground">
                    {block.text}
                  </h1>
                );
              }
              if (block.level === 2) {
                return (
                  <h2 key={idx} className="pt-2 text-base font-semibold tracking-tight text-foreground">
                    {block.text}
                  </h2>
                );
              }
              return (
                <h3 key={idx} className="pt-1 text-sm font-semibold text-foreground">
                  {block.text}
                </h3>
              );
            }
            if (block.kind === "list") {
              return (
                <ul key={idx} className="list-disc space-y-1 pl-5 text-foreground/90">
                  {block.items.map((item, itemIdx) => (
                    <li key={itemIdx}>{item}</li>
                  ))}
                </ul>
              );
            }
            if (block.kind === "table") {
              return (
                <div
                  key={idx}
                  className="overflow-x-auto rounded-xl border border-[color:var(--app-card-border-standard)]"
                >
                  <table className="w-full border-collapse text-left text-xs">
                    <tbody className="divide-y divide-[color:var(--app-separator)]">
                      {block.rows.map((row, rIdx) => (
                        <tr key={rIdx} className={rIdx === 0 ? "bg-muted/50 font-semibold" : ""}>
                          {row.map((cell, cIdx) => (
                            <td key={cIdx} className="px-3 py-2 align-top">
                              {cell}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            }
            return (
              <p key={idx} className="whitespace-pre-wrap text-foreground/90">
                {block.text}
              </p>
            );
          })
        )}
      </div>
    </div>
  );
}

function XlsxWorkbookPreview({ bytes }: { bytes: Uint8Array }) {
  const parsed = useMemo(() => {
    try {
      return { sheets: parseXlsxPreview(bytes), error: null as string | null };
    } catch {
      return {
        sheets: [],
        error: "Could not render this Excel workbook inline. Open externally or download to view.",
      };
    }
  }, [bytes]);
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const safeIdx = Math.min(activeSheetIdx, Math.max(0, parsed.sheets.length - 1));
  const currentSheet = parsed.sheets[safeIdx];

  if (parsed.error) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-2xl border border-dashed p-8 text-center text-sm text-muted-foreground">
        <FileText className="size-8 opacity-60" aria-hidden="true" />
        <p>{parsed.error}</p>
      </div>
    );
  }

  return (
    <div data-testid="files-xlsx-preview" className="flex min-h-0 flex-1 flex-col gap-3">
      {parsed.sheets.length > 1 ? (
        <div className="overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <SegmentedTabs
            value={String(safeIdx)}
            onValueChange={(next) => setActiveSheetIdx(Number.parseInt(next, 10) || 0)}
            ariaLabel="Workbook sheets"
            options={parsed.sheets.map((sheet, idx) => ({
              value: String(idx),
              label: sheet.name,
            }))}
          />
        </div>
      ) : null}
      <DelimitedTableGrid key={safeIdx} rows={currentSheet?.rows ?? []} />
    </div>
  );
}

function PptxSlidesPreview({ bytes }: { bytes: Uint8Array }) {
  const parsed = useMemo(() => {
    try {
      return { slides: parsePptxPreview(bytes), error: null as string | null };
    } catch {
      return {
        slides: [],
        error: "Could not render this presentation inline. Open externally or download to view.",
      };
    }
  }, [bytes]);

  if (parsed.error) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-2xl border border-dashed p-8 text-center text-sm text-muted-foreground">
        <FileText className="size-8 opacity-60" aria-hidden="true" />
        <p>{parsed.error}</p>
      </div>
    );
  }

  return (
    <div
      data-testid="files-pptx-preview"
      className="min-h-0 flex-1 space-y-3 overflow-auto pr-0.5"
    >
      {parsed.slides.length === 0 ? (
        <div className="flex items-center justify-center rounded-2xl border border-dashed p-8 text-sm text-muted-foreground">
          No slide text found in this presentation.
        </div>
      ) : (
        parsed.slides.map((slide) => (
          <section
            key={slide.index}
            className="rounded-2xl border border-[color:var(--app-card-border-standard)] bg-background p-5 shadow-xs"
          >
            <div className="mb-2 flex items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
              <span>Slide {slide.index}</span>
              <span className="tabular-nums">
                {slide.index} / {parsed.slides.length}
              </span>
            </div>
            <h3 className="text-base font-semibold tracking-tight text-foreground">
              {slide.title}
            </h3>
            {slide.lines.length > 0 ? (
              <ul className="mt-2.5 list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-foreground/90">
                {slide.lines.map((line, lineIdx) => (
                  <li key={lineIdx}>{line}</li>
                ))}
              </ul>
            ) : null}
          </section>
        ))
      )}
    </div>
  );
}

function ZipArchivePreview({ bytes }: { bytes: Uint8Array }) {
  const [filter, setFilter] = useState("");
  const parsed = useMemo(() => {
    try {
      return { entries: parseZipPreview(bytes), error: null as string | null };
    } catch {
      return {
        entries: [],
        error: "Could not inspect this archive inline. Download to view its contents.",
      };
    }
  }, [bytes]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return parsed.entries;
    return parsed.entries.filter((entry) => entry.path.toLowerCase().includes(q));
  }, [filter, parsed.entries]);

  if (parsed.error) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-2xl border border-dashed p-8 text-center text-sm text-muted-foreground">
        <FileText className="size-8 opacity-60" aria-hidden="true" />
        <p>{parsed.error}</p>
      </div>
    );
  }

  return (
    <div data-testid="files-zip-preview" className="flex min-h-0 flex-1 flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <input
          type="text"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter archive entries…"
          aria-label="Filter archive entries"
          className="h-9 min-w-0 flex-1 rounded-full border border-[color:var(--app-card-border-standard)] bg-background px-3.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
        />
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {filtered.length} {filtered.length === 1 ? "item" : "items"}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto rounded-2xl border border-[color:var(--app-card-border-standard)]">
        <ul className="divide-y divide-[color:var(--app-separator)] text-xs">
          {filtered.map((entry) => (
            <li
              key={entry.path}
              className="flex items-center justify-between gap-3 px-3.5 py-2 hover:bg-foreground/[0.02]"
            >
              <span className="min-w-0 truncate font-mono text-foreground/90">{entry.path}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {entry.isDirectory ? "Folder" : formatByteLabel(entry.byteSize)}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function MarkdownDocumentPreview({ bytes }: { bytes: Uint8Array }) {
  const { text, truncated } = useMemo(() => {
    const isTruncated = bytes.byteLength > MAX_TEXT_PREVIEW_BYTES;
    const slice = isTruncated ? bytes.subarray(0, MAX_TEXT_PREVIEW_BYTES) : bytes;
    return {
      text: new TextDecoder("utf-8", { fatal: false }).decode(slice),
      truncated: isTruncated,
    };
  }, [bytes]);

  return (
    <div
      data-testid="files-markdown-preview"
      className="min-h-0 flex-1 overflow-auto rounded-2xl border border-[color:var(--app-card-border-standard)] bg-background p-5 sm:p-6"
    >
      <AgentMarkdown text={text} />
      {truncated ? (
        <p className="mt-4 rounded-xl bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          Preview truncated at 512 KB. Open externally or download to read the complete file.
        </p>
      ) : null}
    </div>
  );
}

function CodeDocumentPreview({ bytes, filename }: { bytes: Uint8Array; filename: string }) {
  const [copied, setCopied] = useState(false);
  const { text, lines, truncated } = useMemo(() => {
    const byteTruncated = bytes.byteLength > MAX_TEXT_PREVIEW_BYTES;
    const slice = byteTruncated ? bytes.subarray(0, MAX_TEXT_PREVIEW_BYTES) : bytes;
    const decoded = new TextDecoder("utf-8", { fatal: false }).decode(slice);
    const allLines = decoded.split(/\r?\n/);
    const lineTruncated = allLines.length > MAX_CODE_PREVIEW_LINES;
    return {
      text: decoded,
      lines: lineTruncated ? allLines.slice(0, MAX_CODE_PREVIEW_LINES) : allLines,
      truncated: byteTruncated || lineTruncated,
    };
  }, [bytes]);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error("Could not copy file contents.");
    }
  }, [text]);

  return (
    <div
      data-testid="files-code-preview"
      className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-[color:var(--app-card-border-standard)] bg-background"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[color:var(--app-separator)] bg-muted/30 px-3.5 py-2 text-xs">
        <span className="truncate font-mono text-muted-foreground">
          {fileExtension(filename).toUpperCase() || "TEXT"} · {lines.length} lines
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 gap-1.5 rounded-full px-2.5 text-xs"
          onClick={() => void handleCopy()}
        >
          {copied ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[12px] leading-[1.6]">
        <table className="w-full border-collapse">
          <tbody>
            {lines.map((line, idx) => (
              <tr key={idx} className="align-top">
                <td className="select-none pr-3 text-right tabular-nums text-muted-foreground/60">
                  {idx + 1}
                </td>
                <td className="whitespace-pre-wrap break-words text-foreground">
                  {highlightCodeLine(line, `l-${idx}`)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {truncated ? (
          <p className="mt-3 rounded-xl bg-muted/40 px-3 py-2 font-sans text-xs text-muted-foreground">
            Preview truncated for speed. Open externally or download to view the entire file.
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function UnifiedFilePreviewContent({
  kind,
  bytes,
  filename,
  mimeType,
  onOpenExternal,
}: {
  kind: MediaPreviewKind;
  bytes: Uint8Array;
  filename: string;
  mimeType?: string | null;
  onOpenExternal?: () => void;
}) {
  const objectUrl = useMemo(() => {
    if (kind !== "image" && kind !== "video" && kind !== "audio") {
      return null;
    }
    const resolvedMime = mimeType || defaultMimeForKind(filename, kind);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return URL.createObjectURL(new Blob([copy], { type: resolvedMime }));
  }, [bytes, filename, kind, mimeType]);

  useEffect(() => {
    return () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [objectUrl]);

  if (kind === "pdf") {
    return <PdfCanvasPreview bytes={bytes} />;
  }
  if (kind === "image" && objectUrl) {
    return <ImageLightboxPreview url={objectUrl} alt={filename} />;
  }
  if (kind === "video" && objectUrl) {
    return (
      <div className="flex flex-1 items-center justify-center rounded-2xl bg-black">
        <video
          src={objectUrl}
          controls
          playsInline
          className="max-h-[72dvh] max-w-full rounded-xl"
        />
      </div>
    );
  }
  if (kind === "audio" && objectUrl) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 rounded-2xl border border-[color:var(--app-card-border-standard)] bg-foreground/[0.02] p-8">
        <p className="text-sm font-medium text-foreground">{filename}</p>
        <audio src={objectUrl} controls className="w-full max-w-md" />
      </div>
    );
  }
  if (kind === "csv") {
    return <CsvTablePreview bytes={bytes} filename={filename} />;
  }
  if (kind === "docx") {
    return <DocxDocumentPreview bytes={bytes} />;
  }
  if (kind === "xlsx") {
    return <XlsxWorkbookPreview bytes={bytes} />;
  }
  if (kind === "pptx") {
    return <PptxSlidesPreview bytes={bytes} />;
  }
  if (kind === "zip") {
    return <ZipArchivePreview bytes={bytes} />;
  }
  if (kind === "markdown") {
    return <MarkdownDocumentPreview bytes={bytes} />;
  }
  if (kind === "code") {
    return <CodeDocumentPreview bytes={bytes} filename={filename} />;
  }
  return (
    <div
      data-testid="files-binary-preview"
      className="flex flex-1 flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-[color:var(--app-card-border-standard)] p-8 text-center"
    >
      <FileText className="size-9 text-muted-foreground/70" aria-hidden="true" />
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">{filename}</p>
        <p className="text-xs text-muted-foreground">
          {formatByteLabel(bytes.byteLength)} · Inline preview is not available for this format.
        </p>
      </div>
      {onOpenExternal ? (
        <Button type="button" variant="secondary" size="sm" onClick={onOpenExternal}>
          <ExternalLink className="mr-1.5 size-3.5" aria-hidden="true" />
          {Capacitor.isNativePlatform() ? "Open in system viewer" : "Download file"}
        </Button>
      ) : null}
    </div>
  );
}

export type FilesMediaPreviewEntry = Pick<FileEntry, "name"> & {
  id?: string;
  mimeType?: string | null;
  size?: number;
  updatedAt?: number;
};

export type FilesMediaPreviewTarget<T extends FilesMediaPreviewEntry = FileEntry> = {
  entry: T;
  kind: MediaPreviewKind;
  bytes: Uint8Array;
};

export function FilesMediaPreviewSheet<T extends FilesMediaPreviewEntry = FileEntry>({
  target,
  onClose,
  onDownload,
}: {
  target: FilesMediaPreviewTarget<T> | null;
  onClose: () => void;
  onDownload?: (entry: T) => void;
}) {
  const [openingExternal, setOpeningExternal] = useState(false);

  const handleOpenExternal = useCallback(async () => {
    if (!target || openingExternal) return;
    setOpeningExternal(true);
    try {
      await openBytesInSystemViewer({
        bytes: target.bytes,
        fileName: target.entry.name,
        mimeType: target.entry.mimeType || defaultMimeForKind(target.entry.name, target.kind),
      });
    } catch {
      toast.error("Could not open this file in the system viewer.");
    } finally {
      setOpeningExternal(false);
    }
  }, [openingExternal, target]);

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
                  {formatFileDetails({
                    type: kindSubtitleLabel(target.kind),
                    size: target.bytes.byteLength,
                    updatedAt: target.entry.updatedAt,
                  })}
                </DialogDescription>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {Capacitor.isNativePlatform() ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-9 rounded-full"
                    aria-label={`Open ${target.entry.name} in system viewer`}
                    title="Open in system viewer"
                    disabled={openingExternal}
                    onClick={() => void handleOpenExternal()}
                  >
                    {openingExternal ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <ExternalLink className="size-4" />
                    )}
                  </Button>
                ) : null}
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
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-9 rounded-full"
                    aria-label={`Download ${target.entry.name}`}
                    disabled={openingExternal}
                    onClick={() => void handleOpenExternal()}
                  >
                    <Download className="size-4" />
                  </Button>
                )}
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
              <UnifiedFilePreviewContent
                kind={target.kind}
                bytes={target.bytes}
                filename={target.entry.name}
                mimeType={target.entry.mimeType}
                onOpenExternal={() => void handleOpenExternal()}
              />
            </div>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
