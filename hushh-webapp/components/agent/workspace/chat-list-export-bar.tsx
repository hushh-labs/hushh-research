"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, FileText, Loader2, Table } from "@/components/icons";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { downloadFileBlob } from "@/lib/utils/native-download";
import { cn } from "@/lib/utils";

export const MIN_EXPORT_TABLE_ROWS = 3;
export const MIN_EXPORT_LIST_ITEMS = 6;
const MIN_SUBSTANTIVE_LIST_ITEM_CHARS = 4;

export type StructuredChatExport = {
  kind: "table" | "list";
  title: string;
  slug: string;
  headers: string[];
  rows: string[][];
  itemCount: number;
};

type ParsedListItem = {
  section: string;
  rawText: string;
  item: string;
  details: string;
};

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g;
const TABLE_SEPARATOR_CELL_RE = /^:?-{3,}:?$/;
const LIST_ITEM_RE = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/;
const HEADING_RE = /^\s{0,3}#{1,6}\s+(.+?)\s*#*$/;
const BOLD_HEADING_RE = /^\s*\*\*([^*\n]{2,80})\*\*:?\s*$/;

function stripMarkdownInline(value: string): string {
  return value
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$|[.,;:!?])/g, "$1$2")
    .replace(/(^|\s)_([^_\n]+)_(?=\s|$|[.,;:!?])/g, "$1$2")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function slugifyExportTitle(title: string): string {
  const cleaned = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return cleaned || "one-export";
}

function splitMarkdownTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  let core = trimmed;
  if (core.startsWith("|")) core = core.slice(1);
  if (core.endsWith("|")) core = core.slice(0, -1);
  const cells = core.split("|").map((cell) => stripMarkdownInline(cell));
  return cells.length >= 2 ? cells : null;
}

function isTableSeparatorLine(line: string, expectedCols: number): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  let core = trimmed;
  if (core.startsWith("|")) core = core.slice(1);
  if (core.endsWith("|")) core = core.slice(0, -1);
  const parts = core.split("|").map((cell) => cell.trim());
  if (parts.length < Math.min(2, expectedCols)) return false;
  return parts.every((cell) => TABLE_SEPARATOR_CELL_RE.test(cell));
}

function inferExportTitle(
  lines: string[],
  kind: "table" | "list",
  options?: { preferNearestHeading?: boolean },
): string {
  const headings: string[] = [];
  for (const line of lines) {
    const headingMatch = line.match(HEADING_RE);
    if (headingMatch?.[1]) {
      const cleaned = stripMarkdownInline(headingMatch[1]);
      if (cleaned.length >= 2) headings.push(cleaned.slice(0, 80));
      continue;
    }
    const boldMatch = line.match(BOLD_HEADING_RE);
    if (boldMatch?.[1]) {
      const cleaned = stripMarkdownInline(boldMatch[1]);
      if (cleaned.length >= 2) headings.push(cleaned.slice(0, 80));
    }
  }
  if (headings.length > 0) {
    return options?.preferNearestHeading ? headings[headings.length - 1]! : headings[0]!;
  }
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (LIST_ITEM_RE.test(trimmed) || trimmed.includes("|")) break;
    const cleaned = stripMarkdownInline(trimmed).replace(/:$/, "").trim();
    if (cleaned.length >= 3 && cleaned.length <= 72) {
      return cleaned;
    }
    break;
  }
  return kind === "table" ? "One Table Export" : "One List Export";
}

function splitListItemFields(rawItem: string): { item: string; details: string } {
  const boldColonMatch = rawItem.match(/^\*\*([^*]{2,90})\*\*\s*(?:[:|-]|—|–)\s+(.+)$/);
  if (boldColonMatch?.[1] && boldColonMatch[2]) {
    return {
      item: stripMarkdownInline(boldColonMatch[1]),
      details: stripMarkdownInline(boldColonMatch[2]),
    };
  }
  const plain = stripMarkdownInline(rawItem);
  const colonIdx = plain.indexOf(": ");
  if (colonIdx > 1 && colonIdx <= 64) {
    const head = plain.slice(0, colonIdx).trim();
    const tail = plain.slice(colonIdx + 2).trim();
    if (head && tail && !/^https?$/i.test(head)) {
      return { item: head, details: tail };
    }
  }
  return { item: plain, details: "" };
}

const EXPLICIT_EXPORT_REQUEST_RE =
  /\b(?:export|download|convert\s+(?:this|it|that)?\s*(?:to|into|as)|(?:give|make|create|generate|prepare|save|turn|put)\s+(?:me\s+)?(?:this|it|that|a|an|the)?\s*(?:pdf|csv|sheet|spreadsheet|excel|xlsx))\b|\b(?:as|to|into)\s+(?:a\s+)?(?:pdf|csv|sheet|spreadsheet|excel|xlsx)\b/i;

/** Returns true only when the user explicitly asked to export or download data. */
export function isExportExplicitlyRequested(prompt: string | null | undefined): boolean {
  if (!prompt || typeof prompt !== "string") return false;
  return EXPLICIT_EXPORT_REQUEST_RE.test(prompt.trim());
}

/**
 * Extracts a structured Markdown table (>= 3 data rows) or long list (>= 6 substantive items)
 * from a settled assistant message. Returns null when below export threshold or when the
 * reply is a conversational capability/status answer.
 */
export function extractStructuredChatExport(markdown: string): StructuredChatExport | null {
  const sanitized = markdown.replace(FENCED_CODE_BLOCK_RE, "").trim();
  if (!sanitized) return null;

  const lines = sanitized.split(/\r?\n/);

  // 1. Scan for Markdown tables with >= MIN_EXPORT_TABLE_ROWS data rows.
  let bestTable: { headers: string[]; rows: string[][]; startLine: number } | null = null;
  for (let i = 0; i < lines.length - 2; i += 1) {
    const headerLine = lines[i];
    const separatorLine = lines[i + 1];
    if (!headerLine || !separatorLine) continue;
    const headers = splitMarkdownTableRow(headerLine);
    if (!headers || !headers.some((cell) => cell.length > 0)) continue;
    if (!isTableSeparatorLine(separatorLine, headers.length)) continue;

    const rows: string[][] = [];
    let j = i + 2;
    while (j < lines.length) {
      const rowLine = lines[j];
      if (!rowLine || !rowLine.trim() || !rowLine.includes("|")) break;
      const cells = splitMarkdownTableRow(rowLine);
      if (!cells) break;
      const normalized = headers.map((_, colIndex) => cells[colIndex] ?? "");
      if (normalized.some((cell) => cell.length > 0)) {
        rows.push(normalized);
      }
      j += 1;
    }

    if (
      rows.length >= MIN_EXPORT_TABLE_ROWS &&
      (!bestTable || rows.length > bestTable.rows.length)
    ) {
      bestTable = { headers, rows, startLine: i };
    }
    i = j - 1;
  }

  if (bestTable) {
    // Only infer title from lines ABOVE the table so trailing headings below the table
    // (such as "Why this fits your goals") never mislabel the exported spreadsheet/PDF.
    const leadingLines = lines.slice(0, bestTable.startLine);
    const title = inferExportTitle(leadingLines, "table", { preferNearestHeading: true });
    return {
      kind: "table",
      title,
      slug: slugifyExportTitle(title),
      headers: bestTable.headers,
      rows: bestTable.rows,
      itemCount: bestTable.rows.length,
    };
  }

  // 2. Scan for long numbered/bulleted lists with >= MIN_EXPORT_LIST_ITEMS substantive items.
  let activeSection = "";
  const items: ParsedListItem[] = [];
  for (const line of lines) {
    const headingMatch = line.match(HEADING_RE);
    if (headingMatch?.[1]) {
      activeSection = stripMarkdownInline(headingMatch[1]);
      continue;
    }
    const boldHeadingMatch = line.match(BOLD_HEADING_RE);
    if (boldHeadingMatch?.[1]) {
      activeSection = stripMarkdownInline(boldHeadingMatch[1]);
      continue;
    }
    const listMatch = line.match(LIST_ITEM_RE);
    if (!listMatch?.[1]) continue;
    const rawItem = listMatch[1].trim();
    const cleaned = stripMarkdownInline(rawItem);
    if (cleaned.length < MIN_SUBSTANTIVE_LIST_ITEM_CHARS) continue;
    const parsed = splitListItemFields(rawItem);
    items.push({
      section: activeSection,
      rawText: cleaned,
      item: parsed.item,
      details: parsed.details,
    });
  }

  if (items.length < MIN_EXPORT_LIST_ITEMS) {
    return null;
  }

  const distinctSectionsList = Array.from(
    new Set(items.map((entry) => entry.section).filter(Boolean)),
  );
  const distinctSections = new Set(distinctSectionsList);
  const includeSection = distinctSections.size >= 2;
  let title = inferExportTitle(lines, "list");
  // When a multi-section comparison/brief has peer section headings (e.g. "Apple (AAPL)" &
  // "NVIDIA (NVDA)") and no parent title above them, combine peer section names instead of
  // naming the entire export after only the first section.
  if (
    includeSection &&
    distinctSectionsList.length >= 2 &&
    title.toLowerCase() === distinctSectionsList[0]!.toLowerCase()
  ) {
    const combined =
      distinctSectionsList.length === 2
        ? `${distinctSectionsList[0]} & ${distinctSectionsList[1]}`
        : `${distinctSectionsList.slice(0, 2).join(", ")} & more`;
    title = combined.slice(0, 80);
  }
  const detailsCount = items.filter((entry) => entry.details.length > 0).length;
  const includeDetails = detailsCount >= Math.ceil(items.length / 2);

  // Avoid attaching a noisy PDF/Sheet export bar to short conversational
  // Location/Circle status confirmations, plain member rosters, or One scope
  // capability answers (BUG-005).
  const isLocationStatusConfirmation =
    items.length <= 12 &&
    /(?:active location shares|active public links|pending location requests|active check-in|active (?:save my soul|sms|emergency) alerts|everything is (?:currently )?clear on your location)/i.test(
      sanitized,
    );
  const isPlainCircleLocationRoster =
    !includeDetails &&
    /(?:circle members|location|trusted|sms circle|everything is clear|sharing)/i.test(
      `${title} ${sanitized.slice(0, 220)}`,
    );
  const isScopeOrCapabilityAnswer =
    /(?:here is how i can help you|here is where i can help|your information works like a subscription|included in your subscription|everything i can do|tell me what you want to start with|where i can help you|start with one thing today)/i.test(
      sanitized,
    );
  if (isLocationStatusConfirmation || isPlainCircleLocationRoster || isScopeOrCapabilityAnswer) {
    return null;
  }

  const headers = ["#"];
  if (includeSection) headers.push("Section");
  headers.push("Item");
  if (includeDetails) headers.push("Details");

  const rows = items.map((entry, index) => {
    const row = [String(index + 1)];
    if (includeSection) row.push(entry.section);
    row.push(includeDetails ? entry.item : entry.rawText);
    if (includeDetails) row.push(entry.details);
    return row;
  });

  return {
    kind: "list",
    title,
    slug: slugifyExportTitle(title),
    headers,
    rows,
    itemCount: items.length,
  };
}

const FORMULA_INJECTION_PREFIX_RE = /^[\t\r ]*[=+\-@]/;

/**
 * Escapes an individual CSV cell per RFC-4180 and neutralizes spreadsheet
 * formula injection (=, +, -, @ prefixes) by prepending a single quote.
 */
export function escapeCsvCell(value: string): string {
  const normalized = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const safeValue =
    FORMULA_INJECTION_PREFIX_RE.test(normalized) ||
    normalized.startsWith("\t") ||
    normalized.startsWith("\r")
      ? `'${normalized}`
      : normalized;

  if (/[",\n]/.test(safeValue)) {
    return `"${safeValue.replace(/"/g, '""')}"`;
  }
  return safeValue;
}

/**
 * Converts a structured table or list export into RFC-4180 UTF-8 CSV with
 * formula-injection hardening.
 */
export function buildCsvFromStructuredExport(data: StructuredChatExport): string {
  const allRows = [data.headers, ...data.rows];
  return allRows
    .map((row) => row.map((cell) => escapeCsvCell(cell)).join(","))
    .join("\r\n");
}

function formatUtcExportTimestamp(date: Date): string {
  const iso = date.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/**
 * Lazily imports jsPDF and renders a clean wrapped PDF document for the extracted
 * table or list with a timestamped footer on every page.
 */
export async function generateChatExportPdfBlob(
  data: StructuredChatExport,
  now: Date = new Date(),
): Promise<Blob> {
  const { jsPDF } = await import("jspdf");
  const doc = new jsPDF({ unit: "pt", format: "a4" });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const marginX = 44;
  const contentWidth = pageWidth - marginX * 2;
  const footerReserve = 52;
  const maxY = pageHeight - footerReserve;

  let y = 52;

  // Title block
  doc.setTextColor(15, 23, 42);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(15);
  const titleLines = doc.splitTextToSize(data.title, contentWidth) as string[];
  doc.text(titleLines, marginX, y);
  y += titleLines.length * 19 + 4;

  doc.setTextColor(100, 116, 139);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9.5);
  const countLabel =
    data.kind === "table"
      ? `${data.itemCount} rows · ${data.headers.length} columns`
      : `${data.itemCount} items`;
  doc.text(`One export · ${countLabel}`, marginX, y);
  y += 14;

  doc.setDrawColor(226, 232, 240);
  doc.setLineWidth(0.75);
  doc.line(marginX, y, pageWidth - marginX, y);
  y += 18;

  const ensureSpace = (neededHeight: number, onNewPage?: () => void) => {
    if (y + neededHeight > maxY) {
      doc.addPage();
      y = 52;
      onNewPage?.();
    }
  };

  if (data.kind === "table") {
    const colCount = Math.max(1, data.headers.length);
    const colWidth = contentWidth / colCount;
    const cellPaddingX = 6;

    const drawTableHeader = () => {
      doc.setFillColor(241, 245, 249);
      const headerWrapped = data.headers.map(
        (header) => doc.splitTextToSize(header || " ", colWidth - cellPaddingX * 2) as string[],
      );
      const maxHeaderLines = Math.max(...headerWrapped.map((lines) => lines.length), 1);
      const headerHeight = maxHeaderLines * 13 + 10;
      doc.roundedRect(marginX, y - 11, contentWidth, headerHeight, 4, 4, "F");

      doc.setFont("helvetica", "bold");
      doc.setFontSize(9.5);
      doc.setTextColor(15, 23, 42);
      headerWrapped.forEach((lines, colIdx) => {
        doc.text(lines, marginX + colIdx * colWidth + cellPaddingX, y + 1);
      });
      y += headerHeight + 4;
    };

    drawTableHeader();

    data.rows.forEach((row, rowIdx) => {
      doc.setFont("helvetica", "normal");
      doc.setFontSize(9);
      const wrappedCells = data.headers.map(
        (_, colIdx) =>
          doc.splitTextToSize(row[colIdx] || "", colWidth - cellPaddingX * 2) as string[],
      );
      const maxLines = Math.max(...wrappedCells.map((lines) => lines.length), 1);
      const rowHeight = maxLines * 12.5 + 8;

      ensureSpace(rowHeight, drawTableHeader);

      if (rowIdx % 2 === 1) {
        doc.setFillColor(248, 250, 252);
        doc.rect(marginX, y - 10, contentWidth, rowHeight, "F");
      }

      doc.setFont("helvetica", "normal");
      doc.setFontSize(9);
      doc.setTextColor(30, 41, 59);
      wrappedCells.forEach((lines, colIdx) => {
        doc.text(lines, marginX + colIdx * colWidth + cellPaddingX, y + 1);
      });

      y += rowHeight;
      doc.setDrawColor(241, 245, 249);
      doc.setLineWidth(0.5);
      doc.line(marginX, y - 10, pageWidth - marginX, y - 10);
    });
  } else {
    const sectionIdx = data.headers.indexOf("Section");
    const itemIdx = data.headers.indexOf("Item");
    const detailsIdx = data.headers.indexOf("Details");
    let lastSection = "";

    data.rows.forEach((row, index) => {
      const section = sectionIdx >= 0 ? row[sectionIdx] ?? "" : "";
      if (section && section !== lastSection) {
        ensureSpace(26);
        doc.setFont("helvetica", "bold");
        doc.setFontSize(11);
        doc.setTextColor(15, 23, 42);
        doc.text(section, marginX, y);
        y += 16;
        lastSection = section;
      }

      const itemText = itemIdx >= 0 ? row[itemIdx] ?? "" : row.slice(1).join(" - ");
      const detailsText = detailsIdx >= 0 ? row[detailsIdx] ?? "" : "";
      const fullLine = detailsText ? `${index + 1}. ${itemText}: ${detailsText}` : `${index + 1}. ${itemText}`;

      doc.setFont("helvetica", "normal");
      doc.setFontSize(10);
      const wrapped = doc.splitTextToSize(fullLine, contentWidth) as string[];
      const blockHeight = wrapped.length * 14 + 6;
      ensureSpace(blockHeight);

      doc.setTextColor(30, 41, 59);
      doc.text(wrapped, marginX, y);
      y += blockHeight;
    });
  }

  // Timestamped footer on every page
  const pageCount = doc.getNumberOfPages();
  const stamp = formatUtcExportTimestamp(now);
  for (let page = 1; page <= pageCount; page += 1) {
    doc.setPage(page);
    doc.setDrawColor(226, 232, 240);
    doc.setLineWidth(0.5);
    doc.line(marginX, pageHeight - 36, pageWidth - marginX, pageHeight - 36);

    doc.setFont("helvetica", "normal");
    doc.setFontSize(8.5);
    doc.setTextColor(100, 116, 139);
    doc.text(`Exported ${stamp} · hussh One`, marginX, pageHeight - 22);
    doc.text(`Page ${page} of ${pageCount}`, pageWidth - marginX, pageHeight - 22, {
      align: "right",
    });
  }

  return doc.output("blob") as Blob;
}

export type ChatListExportBarProps = {
  text: string;
  className?: string;
};

const EXPORT_BUTTON_CLASSNAME =
  "relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[8px] border border-black/[0.08] bg-background/80 px-2.5 text-[12px] font-medium text-foreground/85 transition-[background-color,border-color,color,opacity] duration-[120ms] ease-[var(--ease-out)] motion-reduce:transition-none active:enabled:opacity-80 [@media(hover:hover)_and_(pointer:fine)]:hover:border-black/[0.14] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-black/[0.04] [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 disabled:cursor-not-allowed disabled:opacity-55 dark:border-white/[0.10] dark:bg-white/[0.04] [@media(hover:hover)_and_(pointer:fine)]:dark:hover:border-white/[0.18] [@media(hover:hover)_and_(pointer:fine)]:dark:hover:bg-white/[0.08] [@media(hover:hover)_and_(pointer:fine)]:dark:hover:text-zinc-100";

export function ChatListExportBar({ text, className }: ChatListExportBarProps) {
  const structured = useMemo(() => extractStructuredChatExport(text), [text]);
  const [busyFormat, setBusyFormat] = useState<"pdf" | "csv" | null>(null);
  const [doneFormat, setDoneFormat] = useState<"pdf" | "csv" | null>(null);
  const mountedRef = useRef(true);
  const doneTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(doneTimerRef.current);
    };
  }, []);

  if (!structured) return null;

  const markDone = (format: "pdf" | "csv") => {
    if (!mountedRef.current) return;
    setDoneFormat(format);
    window.clearTimeout(doneTimerRef.current);
    doneTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) setDoneFormat(null);
    }, 1500);
  };

  const handleDownloadCsv = async () => {
    if (busyFormat) return;
    setBusyFormat("csv");
    try {
      const csv = buildCsvFromStructuredExport(structured);
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const ok = await downloadFileBlob(
        blob,
        `${structured.slug}.csv`,
        () => mountedRef.current,
      );
      if (ok) markDone("csv");
    } catch {
      morphyToast.error("Could not export sheet.");
    } finally {
      if (mountedRef.current) setBusyFormat(null);
    }
  };

  const handleDownloadPdf = async () => {
    if (busyFormat) return;
    setBusyFormat("pdf");
    try {
      const blob = await generateChatExportPdfBlob(structured);
      const ok = await downloadFileBlob(
        blob,
        `${structured.slug}.pdf`,
        () => mountedRef.current,
      );
      if (ok) markDone("pdf");
    } catch {
      morphyToast.error("Could not export PDF.");
    } finally {
      if (mountedRef.current) setBusyFormat(null);
    }
  };

  const summaryCount =
    structured.kind === "table"
      ? `${structured.itemCount} rows`
      : `${structured.itemCount} items`;

  return (
    <div
      data-testid="chat-list-export-bar"
      data-export-kind={structured.kind}
      className={cn(
        "mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-[14px] border border-black/[0.08] bg-black/[0.02] p-1.5 dark:border-white/[0.10] dark:bg-white/[0.03]",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 pl-1">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] border border-black/[0.07] bg-background/90 text-foreground/70 dark:border-white/[0.09] dark:bg-white/[0.06] dark:text-zinc-300">
          {structured.kind === "table" ? (
            <Table className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <FileText className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </span>
        <div className="min-w-0">
          <p className="truncate text-[12.5px] font-medium leading-tight text-foreground/90">
            {structured.title}
          </p>
          <p className="text-[11px] leading-tight text-muted-foreground">
            {summaryCount} · PDF or Sheet
          </p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={() => void handleDownloadPdf()}
          disabled={busyFormat !== null}
          className={EXPORT_BUTTON_CLASSNAME}
          aria-label="Download PDF"
          title={`Download ${structured.slug}.pdf`}
        >
          {busyFormat === "pdf" ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : doneFormat === "pdf" ? (
            <Check
              className="h-3.5 w-3.5 text-[color:var(--app-accent)]"
              aria-hidden="true"
            />
          ) : (
            <FileText className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          <span>PDF</span>
          <MaterialRipple variant="none" effect="glass" disabled={busyFormat !== null} />
        </button>
        <button
          type="button"
          onClick={() => void handleDownloadCsv()}
          disabled={busyFormat !== null}
          className={EXPORT_BUTTON_CLASSNAME}
          aria-label="Download CSV sheet"
          title={`Download ${structured.slug}.csv`}
        >
          {busyFormat === "csv" ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : doneFormat === "csv" ? (
            <Check
              className="h-3.5 w-3.5 text-[color:var(--app-accent)]"
              aria-hidden="true"
            />
          ) : (
            <Table className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          <span>Sheet</span>
          <MaterialRipple variant="none" effect="glass" disabled={busyFormat !== null} />
        </button>
      </div>
    </div>
  );
}
