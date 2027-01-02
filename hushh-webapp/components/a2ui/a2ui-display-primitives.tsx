"use client";

import { Fragment, useId, useState } from "react";
import dynamic from "next/dynamic";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { AspectRatio } from "@/components/ui/aspect-ratio";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  formatMarketQuoteCurrencyValue,
  humanizeA2uiCellValue,
  humanizeA2uiCopy,
  humanizeA2uiKeyLabel,
  humanizeA2uiStatusLabel,
} from "@/lib/a2ui/humanize-a2ui";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Button as MorphyButton } from "@hushh/morphy/ui/button";
import { SurfaceDataTableShell } from "@/components/app-ui/surfaces";
import { RowDescription, RowLabel } from "@/components/app-ui/typography";
import { CheckIcon, ExternalLink, FileText, Globe } from "@/components/icons";
import {
  a2uiTableRows,
  readA2uiBinding,
  readA2uiString,
  resolveA2uiAllocationItems,
  resolveA2uiChartPoints,
  type A2uiComponent,
  type A2uiSurface,
  type A2uiTableCell,
} from "@/lib/a2ui/surface-store";
import { resolveSemanticRoleClasses, type A2uiInstitutionBadge } from "@/lib/a2ui/theme";
import { cn } from "@/lib/utils";

const A2uiCharts = dynamic(() => import("./a2ui-charts").then((m) => m.A2uiTimeSeriesChart), {
  ssr: false,
  loading: () => <Skeleton className="h-[180px] w-full rounded-[12px]" />,
});
const A2uiBars = dynamic(() => import("./a2ui-charts").then((m) => m.A2uiBarChart), {
  ssr: false,
  loading: () => <Skeleton className="h-[180px] w-full rounded-[12px]" />,
});

const ALLOCATION_FILLS = [
  "bg-[color:var(--app-accent)]",
  "bg-[color:var(--chart-2)]",
  "bg-[color:var(--chart-3)]",
  "bg-[color:var(--chart-4)]",
  "bg-[color:var(--chart-5)]",
] as const;

export function A2uiInstitutionChip({ badge }: { badge: A2uiInstitutionBadge }) {
  return (
    <div
      data-slot="a2ui-institution-badge"
      className="inline-flex max-w-full items-center gap-2 rounded-full border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] px-2.5 py-1 text-xs"
    >
      <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-accent-tint)] text-one-caption font-semibold text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]">
        {badge.monogram ?? badge.name.slice(0, 2).toUpperCase()}
      </span>
      <span className="break-words font-medium text-foreground">{badge.name}</span>
      {badge.subtitle ? (
        <span className="hidden break-words text-muted-foreground sm:inline">
          · {badge.subtitle}
        </span>
      ) : null}
    </div>
  );
}

const A2UI_NUMERIC_CELL_RE = /^[+-]?(?:\$[\d,]+(?:\.\d+)?|[\d,]+(?:\.\d+)?%?|~?\$[\d,]+(?:\.\d+)?)$/;
const SAFE_GMAIL_URL_RE = /^https:\/\/mail\.google\.com\/mail\/[^\s"'<>]+$/i;
const SAFE_GMAIL_THREAD_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;

function isA2uiNumericValue(cell: A2uiTableCell): boolean {
  if (typeof cell === "number") return true;
  if (typeof cell !== "string") return false;
  return A2UI_NUMERIC_CELL_RE.test(cell.trim());
}

function resolveSafeMailUrl(
  rawUrl: unknown,
  threadId?: unknown,
  accountEmail?: unknown,
): string | null {
  if (typeof rawUrl === "string") {
    const trimmed = rawUrl.trim();
    if (SAFE_GMAIL_URL_RE.test(trimmed)) return trimmed;
    const embedded = trimmed.match(/https:\/\/mail\.google\.com\/mail\/[^\s"'<>)]+/i);
    if (embedded?.[0] && SAFE_GMAIL_URL_RE.test(embedded[0])) return embedded[0];
  }
  if (typeof threadId === "string" && SAFE_GMAIL_THREAD_ID_RE.test(threadId.trim())) {
    const cleanId = threadId.trim();
    if (typeof accountEmail === "string" && accountEmail.includes("@")) {
      return `https://mail.google.com/mail/?authuser=${encodeURIComponent(accountEmail.trim())}#all/${encodeURIComponent(cleanId)}`;
    }
    return `https://mail.google.com/mail/#all/${encodeURIComponent(cleanId)}`;
  }
  return null;
}

function isMailTableSurface(label: string, columns: string[], surface?: A2uiSurface): boolean {
  const surfaceKind =
    typeof surface?.dataModel?.surfaceKind === "string"
      ? surface.dataModel.surfaceKind.trim().toLowerCase()
      : "";
  if (surfaceKind === "mail_brief" || surfaceKind === "matched_mail") return true;
  if (/\bmail\b|\binbox\b|\bemail\b/i.test(label)) return true;
  const lowerCols = columns.map((col) => col.trim().toLowerCase());
  return (
    lowerCols.includes("email") ||
    lowerCols.includes("subject") ||
    (lowerCols.includes("from") && (lowerCols.includes("summary") || lowerCols.includes("snippet")))
  );
}

type MailRowPresentation = {
  subject: string;
  sender: string | null;
  date: string | null;
  snippet: string | null;
  openUrl: string | null;
};

function buildMailRowPresentation(
  columns: string[],
  row: A2uiTableCell[],
  rowIndex: number,
  surface?: A2uiSurface,
): MailRowPresentation {
  const lowerCols = columns.map((col) => col.trim().toLowerCase());
  const readCol = (matcher: (col: string) => boolean): string | null => {
    const idx = lowerCols.findIndex(matcher);
    if (idx < 0) return null;
    const raw = row[idx];
    if (raw === null || raw === undefined) return null;
    const str = String(raw).trim();
    return str || null;
  };

  const dataItems = Array.isArray(surface?.dataModel?.items)
    ? surface.dataModel.items
    : Array.isArray(surface?.dataModel?.mailItems)
      ? surface.dataModel.mailItems
      : null;
  const metaRecord =
    dataItems &&
    dataItems[rowIndex] &&
    typeof dataItems[rowIndex] === "object" &&
    !Array.isArray(dataItems[rowIndex])
      ? (dataItems[rowIndex] as Record<string, unknown>)
      : null;

  const rawLinkCell = readCol((c) => c === "link" || c === "url" || c === "open" || c === "gmail");
  const anyCellUrl = row
    .map((cell) => resolveSafeMailUrl(cell))
    .find((url): url is string => Boolean(url)) ?? null;
  const openUrl =
    resolveSafeMailUrl(
      metaRecord?.gmailUrl ?? metaRecord?.gmail_url ?? metaRecord?.openUrl ?? metaRecord?.open_url ?? metaRecord?.url ?? rawLinkCell,
      metaRecord?.threadId ?? metaRecord?.thread_id ?? metaRecord?.messageId ?? metaRecord?.message_id,
      metaRecord?.accountEmail ?? metaRecord?.account_email,
    ) ?? anyCellUrl;

  let subject =
    (typeof metaRecord?.subject === "string" && metaRecord.subject.trim()) ||
    readCol((c) => c === "subject" || c === "email" || c === "title" || c === "thread") ||
    humanizeA2uiCellValue(row[0] ?? "Mail");
  let sender =
    (typeof metaRecord?.sender === "string" && metaRecord.sender.trim()) ||
    (typeof metaRecord?.from === "string" && metaRecord.from.trim()) ||
    readCol((c) => c === "from" || c === "sender" || c === "account");
  let date =
    (typeof metaRecord?.date === "string" && metaRecord.date.trim()) ||
    (typeof metaRecord?.receivedAt === "string" && metaRecord.receivedAt.trim()) ||
    (typeof metaRecord?.received_at === "string" && metaRecord.received_at.trim()) ||
    readCol((c) => c === "date" || c === "received" || c === "when" || c === "time");
  let snippet =
    (typeof metaRecord?.snippet === "string" && metaRecord.snippet.trim()) ||
    (typeof metaRecord?.summary === "string" && metaRecord.summary.trim()) ||
    (typeof metaRecord?.detail === "string" && metaRecord.detail.trim()) ||
    readCol((c) => c === "summary" || c === "snippet" || c === "detail" || c === "preview") ||
    (columns.length >= 2 && row[1] !== null && row[1] !== undefined ? String(row[1]).trim() : null);

  // Strip raw Gmail URLs out of display prose when surfaced as a dedicated link.
  if (snippet && openUrl) {
    snippet = snippet.replace(openUrl, "").replace(/\s{2,}/g, " ").trim() || null;
  }
  if (subject && openUrl) {
    subject = subject.replace(openUrl, "").trim() || "Mail";
  }

  // If 2-column ("Email", "Summary") packs "From: X · Date" or "Sender | Subject" into summary/subject, unpack cleanly.
  if (!sender && snippet) {
    const fromPrefix = /^From:\s*([^|·\n]+?)(?:\s*[|·]\s*(.+))?$/i.exec(snippet);
    if (fromPrefix?.[1]) {
      sender = fromPrefix[1].trim();
      snippet = fromPrefix[2]?.trim() || null;
    }
  }
  if (date) {
    date = humanizeA2uiCellValue(date);
  }
  return {
    subject: humanizeA2uiCopy(subject) ?? subject,
    sender: sender ? humanizeA2uiCopy(sender) ?? sender : null,
    date,
    snippet: snippet ? humanizeA2uiCopy(snippet) ?? snippet : null,
    openUrl,
  };
}

function resolveMetricValueTypographyClass(val: string, itemCount: number): string {
  const trimmed = val.trim();
  const isCompactNumeric = /^[$€£¥₹+\-−]?[\d,]+(?:\.\d+)?[%kKmMbB]?$/.test(trimmed);
  const wrapClass = isCompactNumeric && trimmed.length <= 14 ? "whitespace-nowrap" : "break-words";
  const baseClass = "mt-1.5 font-semibold text-foreground tabular-nums";
  if (itemCount === 1) {
    return cn(
      baseClass,
      "leading-[1.2] tracking-[-0.02em]",
      trimmed.length > 14 ? "text-[0.9375rem] sm:text-[1.0625rem]" : "text-[1.125rem] sm:text-[1.25rem]",
      wrapClass,
    );
  }
  const sizeClass =
    trimmed.length > 14
      ? "text-[0.8125rem] sm:text-[0.9375rem] tracking-[-0.015em]"
      : trimmed.length >= 11
        ? "text-[0.875rem] sm:text-[1rem] tracking-[-0.02em]"
        : "text-[0.9375rem] sm:text-[1.0625rem] tracking-[-0.02em]";
  return cn(baseClass, "leading-[1.25]", sizeClass, wrapClass);
}

function SurfaceTable({
  label,
  columns,
  rows,
  previewRows,
  surface,
}: {
  label: string;
  columns: string[];
  rows: A2uiTableCell[][];
  previewRows?: number;
  surface?: A2uiSurface;
}) {
  const tableId = useId();
  const [expanded, setExpanded] = useState(false);
  if (!rows.length) return <RowDescription>No entries to display.</RowDescription>;

  const canExpand = previewRows !== undefined && previewRows < rows.length;
  const visible = canExpand && !expanded ? rows.slice(0, previewRows) : rows;

  if (isMailTableSurface(label, columns, surface)) {
    return (
      <div className="min-w-0 space-y-2.5" data-slot="a2ui-mail-table">
        <ul
          id={tableId}
          aria-label={label}
          data-slot="a2ui-mail-list"
          className="divide-y divide-[color:var(--app-separator)]/50 overflow-hidden rounded-[12px] border border-[color:var(--app-card-border-standard)] bg-foreground/[0.015] dark:bg-white/[0.02]"
        >
          {visible.map((row, index) => {
            const mail = buildMailRowPresentation(columns, row, index, surface);
            return (
              <li
                key={index}
                data-slot="a2ui-mail-row"
                className="flex min-w-0 flex-col gap-1.5 px-3.5 py-3 transition-colors [@media(hover:hover)]:hover:bg-foreground/[0.025]"
              >
                {mail.sender || mail.date ? (
                  <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-one-caption text-muted-foreground">
                    {mail.sender ? (
                      <span className="min-w-0 break-words font-medium text-foreground/85 [overflow-wrap:anywhere]">
                        {mail.sender}
                      </span>
                    ) : <span />}
                    {mail.date ? (
                      <span className="shrink-0 tabular-nums text-one-caption text-muted-foreground">
                        {mail.date}
                      </span>
                    ) : null}
                  </div>
                ) : null}
                <p className="min-w-0 whitespace-normal break-words text-one-heading font-semibold text-foreground [overflow-wrap:anywhere]">
                  {mail.subject}
                </p>
                {mail.snippet ? (
                  <p className="min-w-0 whitespace-normal break-words text-one-body text-muted-foreground [overflow-wrap:anywhere]">
                    {mail.snippet}
                  </p>
                ) : null}
                {mail.openUrl ? (
                  <div className="pt-0.5">
                    <a
                      href={mail.openUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-slot="a2ui-mail-open-link"
                      className="inline-flex items-center gap-1 text-one-action font-semibold text-[color:var(--app-accent-deep)] underline-offset-2 hover:underline dark:text-[color:var(--app-accent-bright)]"
                    >
                      Open mail
                      <ExternalLink aria-hidden="true" className="size-3" />
                    </a>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
        {canExpand ? (
          <Button
            type="button"
            size="compact"
            variant="outline"
            aria-controls={tableId}
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? "Show fewer rows" : `Show all ${rows.length} rows`}
          </Button>
        ) : null}
      </div>
    );
  }

  const numericCols = columns.map((_, colIdx) => {
    const nonNull = visible
      .map((row) => row[colIdx] ?? null)
      .filter((cell) => cell !== null && String(cell).trim().length > 0);
    return nonNull.length > 0 && nonNull.every((cell) => isA2uiNumericValue(cell));
  });
  const isScrollable = visible.length > 10;
  return (
    <div
      className="min-w-0 space-y-2"
      data-slot="a2ui-data-table"
      data-scrollable={isScrollable ? "true" : undefined}
    >
      <SurfaceDataTableShell
        className={cn(
          "max-w-full overflow-hidden rounded-[12px] border border-[color:var(--app-card-border-standard)] bg-transparent shadow-none",
          isScrollable &&
            "[&_[data-slot=table-container]]:max-h-[24rem] [&_[data-slot=table-container]]:overflow-y-auto [&_[data-slot=table-container]]:overscroll-y-contain [&_[data-slot=table-container]]:scrollbar-thin",
        )}
      >
        <Table
          id={tableId}
          aria-label={label}
          className="w-full min-w-0 table-auto text-[12px] leading-[1.35] sm:text-[13px] sm:leading-[1.4]"
        >
          <TableHeader
            className={cn(
              isScrollable &&
                "sticky top-0 z-10 bg-[color:color-mix(in_oklab,var(--foreground)_9%,var(--background))] shadow-[inset_0_-1px_0_var(--app-card-border-standard)]",
            )}
          >
            <TableRow className={cn(!isScrollable && "bg-foreground/[0.025] dark:bg-white/[0.03]")}>
              {columns.map((column, index) => (
                <TableHead
                  key={index}
                  className={cn(
                    "h-8 px-2 py-1.5 sm:px-2.5 whitespace-normal sm:whitespace-normal break-words text-[11px] font-medium text-muted-foreground",
                    numericCols[index] && "whitespace-nowrap sm:whitespace-nowrap text-right",
                  )}
                >
                  {column}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((row, index) => (
              <TableRow
                key={index}
                className="transition-colors [@media(hover:hover)]:hover:bg-foreground/[0.025]"
              >
                {row.map((cell, columnIndex) => {
                  const safeUrl = resolveSafeMailUrl(cell);
                  return (
                    <TableCell
                      key={columnIndex}
                      className={cn(
                        "px-2 py-2 sm:px-2.5 align-top text-[12px] leading-[1.35] sm:text-[13px] sm:leading-[1.4] tabular-nums whitespace-normal sm:whitespace-normal break-words [overflow-wrap:anywhere]",
                        numericCols[columnIndex] &&
                          "whitespace-nowrap sm:whitespace-nowrap text-right font-medium tracking-[-0.015em] text-foreground",
                      )}
                    >
                      {safeUrl ? (
                        <a
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 font-semibold text-[color:var(--app-accent-deep)] underline-offset-2 hover:underline dark:text-[color:var(--app-accent-bright)]"
                        >
                          Open mail
                          <ExternalLink aria-hidden="true" className="size-3" />
                        </a>
                      ) : (
                        (() => {
                          const displayCell = humanizeA2uiCellValue(cell);
                          const isMarketQuotesSurface =
                            surface?.dataModel?.surfaceKind === "market_quotes";
                          if (isMarketQuotesSurface && columnIndex > 0 && typeof row[0] === "string") {
                            return formatMarketQuoteCurrencyValue(row[0], displayCell);
                          }
                          return displayCell;
                        })()
                      )}
                    </TableCell>
                  );
                })}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </SurfaceDataTableShell>
      {canExpand ? (
        <Button
          type="button"
          size="compact"
          variant="outline"
          aria-controls={tableId}
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Show fewer rows" : `Show all ${rows.length} rows`}
        </Button>
      ) : null}
    </div>
  );
}

export function renderA2uiDisplayPrimitive(
  node: A2uiComponent,
  surface: A2uiSurface,
  triggerAction: (intent: string) => void,
): React.ReactNode | undefined {
  switch (node.component) {
    case "TextBlock": {
      const rawText = readA2uiString(surface, node.text);
      const text = node.emphasis === "code" ? rawText : humanizeA2uiCopy(rawText);
      if (text === null) return null;
      const roleClasses = node.semanticRole
        ? resolveSemanticRoleClasses(node.semanticRole).glyph
        : undefined;
      if (node.emphasis === "title") {
        return (
          <h3 className={cn("text-one-title font-semibold text-foreground", roleClasses)}>
            {text}
          </h3>
        );
      }
      if (node.emphasis === "code") {
        return (
          <code className="block overflow-x-auto rounded-[10px] bg-foreground/[0.04] px-3 py-2 font-mono text-one-caption text-foreground dark:bg-white/[0.06]">
            {text}
          </code>
        );
      }
      if (node.emphasis === "muted") {
        return (
          <p className={cn("text-one-caption font-normal text-muted-foreground [overflow-wrap:anywhere]", roleClasses)}>
            {text}
          </p>
        );
      }
      return (
        <p className={cn("text-one-body font-normal text-foreground [overflow-wrap:anywhere]", roleClasses)}>
          {text}
        </p>
      );
    }
    case "KeyValueList": {
      const title = humanizeA2uiCopy(readA2uiString(surface, node.title));
      // Quiet Precision standard: flat single-layer <dl>, zero nested bordered box,
      // and zero forced single-line ellipsis truncation on money, dates, or questions.
      return (
        <div data-slot="a2ui-key-value-list" className="min-w-0 space-y-2">
          {title ? (
            <p className="text-one-heading font-semibold text-muted-foreground">
              {title}
            </p>
          ) : null}
          <dl className="min-w-0 divide-y divide-[color:var(--app-separator)]/55 border-y border-[color:var(--app-separator)]/45">
            {node.rows.map((row, index) => {
              const rowLabel = humanizeA2uiKeyLabel(row.label);
              const val = humanizeA2uiCellValue(readA2uiString(surface, row.value) ?? "");
              const desc = humanizeA2uiCopy(readA2uiString(surface, row.description)) ?? undefined;
              const roleClasses = row.semanticRole
                ? resolveSemanticRoleClasses(row.semanticRole).glyph
                : undefined;
              const isCompactInline =
                val.length <= 18 &&
                rowLabel.length <= 16 &&
                !val.includes("\n") &&
                !desc;
              if (!isCompactInline) {
                return (
                  <div
                    key={`${row.label}-${index}`}
                    data-slot="a2ui-kv-stacked"
                    className="min-w-0 space-y-1.5 py-3 first:pt-2.5 last:pb-2.5"
                  >
                    <dt className="text-one-caption font-normal text-muted-foreground">
                      {rowLabel}
                    </dt>
                    <dd
                      className={cn(
                        "text-one-label font-semibold text-foreground tabular-nums [overflow-wrap:anywhere]",
                        roleClasses,
                      )}
                    >
                      {val}
                    </dd>
                    {desc ? (
                      <p className="text-one-caption text-muted-foreground [overflow-wrap:anywhere]">
                        {desc}
                      </p>
                    ) : null}
                  </div>
                );
              }
              return (
                <div
                  key={`${row.label}-${index}`}
                  data-slot="a2ui-kv-inline"
                  className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2.5"
                >
                  <dt className="shrink-0 text-one-caption font-normal text-muted-foreground">
                    {rowLabel}
                  </dt>
                  <dd
                    className={cn(
                      "min-w-0 text-right text-one-label font-semibold text-foreground tabular-nums [overflow-wrap:anywhere]",
                      roleClasses,
                    )}
                  >
                    {val}
                  </dd>
                </div>
              );
            })}
          </dl>
        </div>
      );
    }
    case "PersonBadge": {
      const name = readA2uiString(surface, node.name) ?? "Connection";
      const subtitle = readA2uiString(surface, node.subtitle);
      const role = resolveSemanticRoleClasses(node.semanticRole ?? "people");
      const initials =
        node.initials ??
        (name
          .split(/\s+/)
          .slice(0, 2)
          .map((p) => p[0]?.toUpperCase() ?? "")
          .join("") ||
          "ON");
      return (
        <div
          data-slot="a2ui-person-badge"
          className="flex min-w-0 items-center justify-between gap-3 rounded-[12px] bg-foreground/[0.03] px-3 py-2.5 dark:bg-white/[0.04]"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <Avatar className="size-8 shrink-0">
              <AvatarFallback className={cn("text-xs font-semibold", role.tile, role.glyph)}>
                {initials}
              </AvatarFallback>
            </Avatar>
            <div className="min-w-0">
              <p className="text-one-label font-semibold text-foreground [overflow-wrap:anywhere]">
                {name}
              </p>
              {subtitle ? (
                <p className="text-one-caption text-muted-foreground [overflow-wrap:anywhere]">
                  {subtitle}
                </p>
              ) : null}
            </div>
          </div>
          {node.roleLabel ? (
            <Badge variant="outline" className={cn("shrink-0 text-one-action", role.tile, role.border, role.glyph)}>
              {node.roleLabel}
            </Badge>
          ) : null}
        </div>
      );
    }
    case "StatusBadge": {
      const rawLabel = readA2uiString(surface, node.label);
      if (rawLabel === null) return null;
      const label = humanizeA2uiStatusLabel(rawLabel);
      const role = resolveSemanticRoleClasses(node.semanticRole);
      return (
        <Badge
          data-slot="a2ui-status-badge"
          variant="outline"
          className={cn(
            "w-fit text-one-action font-semibold tabular-nums whitespace-normal [overflow-wrap:anywhere]",
            role.tile,
            role.border,
            role.glyph,
          )}
        >
          {label}
        </Badge>
      );
    }
    case "AlertBanner": {
      const title = readA2uiString(surface, node.title) ?? "";
      const description = readA2uiString(surface, node.description);
      const role = resolveSemanticRoleClasses(node.semanticRole);
      return (
        <Alert
          data-slot="a2ui-alert-banner"
          variant={node.semanticRole === "danger" ? "destructive" : "default"}
          className={cn(
            node.semanticRole && node.semanticRole !== "danger"
              ? cn(role.tile, role.border)
              : node.semanticRole !== "danger"
                ? "!border-foreground/[0.08] !bg-foreground/[0.04] dark:!border-white/[0.1] dark:!bg-white/[0.05]"
                : undefined,
          )}
        >
          <AlertTitle className={role.glyph}>{title}</AlertTitle>
          {description ? <AlertDescription>{description}</AlertDescription> : null}
        </Alert>
      );
    }
    case "CitationList":
      return (
        <div data-slot="a2ui-citation-list" className="flex flex-wrap gap-1.5">
          {node.items.map((item) => (
            <HoverCard key={item.label}>
              <HoverCardTrigger asChild>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded-full border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] px-2.5 py-1 text-xs text-muted-foreground transition-[color,background-color,opacity] duration-[120ms] active:duration-0 active:opacity-80 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[color:var(--app-neutral-fill)] [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
                >
                  <Globe className="size-3" />
                  <span>{item.label}</span>
                </button>
              </HoverCardTrigger>
              <HoverCardContent className="w-64 space-y-1">
                <RowLabel>{item.label}</RowLabel>
                {item.domain ? <RowDescription>{item.domain}</RowDescription> : null}
                {item.detail ? <p className="text-xs text-muted-foreground">{item.detail}</p> : null}
              </HoverCardContent>
            </HoverCard>
          ))}
        </div>
      );
    case "BreadcrumbTrail":
      return (
        <Breadcrumb data-slot="a2ui-breadcrumb-trail">
          <BreadcrumbList>
            {node.items.map((item, idx) => (
              <Fragment key={`${item}-${idx}`}>
                <BreadcrumbItem>
                  <BreadcrumbPage className="text-xs">{item}</BreadcrumbPage>
                </BreadcrumbItem>
                {idx < node.items.length - 1 ? <BreadcrumbSeparator /> : null}
              </Fragment>
            ))}
          </BreadcrumbList>
        </Breadcrumb>
      );
    case "ProgressBar": {
      const label = readA2uiString(surface, node.label);
      const detail = readA2uiString(surface, node.detail);
      return (
        <div data-slot="a2ui-progress-bar" className="space-y-1.5">
          {label || detail ? (
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-foreground">{label ?? ""}</span>
              <span className="text-muted-foreground tabular-nums">{detail ?? `${Math.round(node.value)}%`}</span>
            </div>
          ) : null}
          <Progress value={node.value} />
        </div>
      );
    }
    case "StepTracker":
      return (
        <ol
          data-slot="a2ui-step-tracker"
          className="grid grid-cols-1 gap-2 sm:grid-cols-3"
        >
          {node.steps.map((step, index) => {
            const role = resolveSemanticRoleClasses(
              step.status === "completed"
                ? "success"
                : step.status === "active"
                  ? "action"
                  : step.status === "attention"
                    ? "warning"
                    : "neutral",
            );
            return (
              <li
                key={`${step.label}-${index}`}
                className={cn(
                  "flex items-center gap-2 rounded-[var(--app-card-radius-compact)] border px-2.5 py-1.5 text-xs",
                  role.tile,
                  role.border,
                )}
              >
                <span className={cn("inline-flex size-4 shrink-0 items-center justify-center rounded-full text-one-caption font-semibold", role.glyph)}>
                  {step.status === "completed" ? <CheckIcon className="size-3" /> : index + 1}
                </span>
                <span className="break-words font-medium text-foreground">{step.label}</span>
              </li>
            );
          })}
        </ol>
      );
    case "SkeletonPlaceholder":
      return (
        <div data-slot="a2ui-skeleton" className="space-y-2">
          {Array.from({ length: node.lines ?? 3 }, (_, idx) => (
            <Skeleton key={idx} className={cn("h-4", idx === 0 ? "w-2/3" : "w-full")} />
          ))}
        </div>
      );
    case "SpinnerIndicator": {
      const label = readA2uiString(surface, node.label);
      return (
        <div data-slot="a2ui-spinner" className="inline-flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-4" />
          {label ? <span>{label}</span> : null}
        </div>
      );
    }
    case "KbdHint": {
      const label = readA2uiString(surface, node.label);
      return (
        <div data-slot="a2ui-kbd-hint" className="inline-flex items-center gap-2 text-xs text-muted-foreground">
          <KbdGroup>
            {node.keys.map((k) => (
              <Kbd key={k}>{k}</Kbd>
            ))}
          </KbdGroup>
          {label ? <span>{label}</span> : null}
        </div>
      );
    }
    case "TooltipHint": {
      const label = readA2uiString(surface, node.label) ?? "";
      const content = readA2uiString(surface, node.content) ?? "";
      return (
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                className="inline-flex items-center rounded-sm text-xs text-muted-foreground underline decoration-dotted underline-offset-2 transition-[color,opacity] duration-[120ms] active:duration-0 active:opacity-80 [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
              >
                {label}
              </button>
            </TooltipTrigger>
            <TooltipContent>{content}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      );
    }
    case "SeparatorLine":
      return <Separator orientation={node.orientation ?? "horizontal"} />;
    case "EmptyState": {
      const title = readA2uiString(surface, node.title) ?? "";
      const description = readA2uiString(surface, node.description);
      return (
        <Empty data-slot="a2ui-empty-state" className="py-6">
          <EmptyHeader>
            <EmptyTitle>{title}</EmptyTitle>
            {description ? <EmptyDescription>{description}</EmptyDescription> : null}
          </EmptyHeader>
          {node.action ? (
            <EmptyContent>
              <MorphyButton
                type="button"
                size="compact"
                variant="blue-gradient"
                onClick={() => triggerAction(node.action!.intent)}
              >
                {node.action.label}
              </MorphyButton>
            </EmptyContent>
          ) : null}
        </Empty>
      );
    }
    case "MetricStrip": {
      const itemCount = node.items.length;
      const gridColsClass =
        itemCount === 1
          ? "grid-cols-1"
          : itemCount === 2
            ? "grid-cols-2"
            : itemCount === 3
              ? "grid-cols-2 @[28rem]:grid-cols-3 [&>*:last-child:nth-child(odd)]:col-span-2 @[28rem]:[&>*:last-child:nth-child(odd)]:col-span-1"
              : "grid-cols-2 @[36rem]:grid-cols-4";
      return (
        <div data-slot="a2ui-metric-strip" className="@container min-w-0">
          <div className={cn("grid gap-2.5 sm:gap-3", gridColsClass)}>
            {node.items.map((item, idx) => {
              const rawVal = humanizeA2uiCellValue(readA2uiString(surface, item.value) ?? "");
              const val =
                surface.dataModel?.surfaceKind === "market_quotes"
                  ? formatMarketQuoteCurrencyValue(item.label, rawVal)
                  : rawVal;
              const delta = humanizeA2uiCopy(readA2uiString(surface, item.delta));
              const inferredRole =
                item.semanticRole ??
                (delta && /^\+/.test(delta.trim())
                  ? "success"
                  : delta && /^[-−]/.test(delta.trim()) && !/^--/.test(delta.trim())
                    ? "danger"
                    : undefined);
              const role = inferredRole ? resolveSemanticRoleClasses(inferredRole) : null;
              return (
                <div
                  key={`${item.label}-${idx}`}
                  data-slot="a2ui-metric-tile"
                  className="min-w-0 rounded-[12px] bg-foreground/[0.03] p-3 sm:p-3.5 dark:bg-white/[0.04]"
                >
                  <p className="text-[11px] leading-[1.35] sm:text-[12px] font-medium text-muted-foreground [overflow-wrap:anywhere]">
                    {humanizeA2uiKeyLabel(item.label)}
                  </p>
                  <div
                    data-slot="a2ui-metric-value"
                    className={resolveMetricValueTypographyClass(val, itemCount)}
                  >
                    {val}
                  </div>
                  {delta ? (
                    <p
                      className={cn(
                        "mt-1 text-[11px] leading-[1.35] sm:text-[12px] font-medium tracking-[-0.01em] tabular-nums [overflow-wrap:anywhere]",
                        role ? role.glyph : "text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]",
                      )}
                    >
                      {delta}
                    </p>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      );
    }
    case "DataTable": {
      const rows = a2uiTableRows(readA2uiBinding(surface, node.rows), node.columns.length);
      return rows ? (
        <SurfaceTable
          label={node.label}
          columns={node.columns}
          rows={rows}
          previewRows={node.previewRows}
          surface={surface}
        />
      ) : null;
    }
    case "PaginationBar":
      return (
        <Pagination data-slot="a2ui-pagination-bar">
          <PaginationContent>
            <PaginationItem>
              <PaginationPrevious
                href="#"
                aria-disabled={node.page <= 1 ? "true" : undefined}
                tabIndex={node.page <= 1 ? -1 : undefined}
                className={node.page <= 1 ? "pointer-events-none opacity-45" : undefined}
                onClick={(event) => {
                  event.preventDefault();
                  if (node.page > 1) {
                    triggerAction(`${node.intentPrefix ?? "page"}:${node.page - 1}`);
                  }
                }}
              />
            </PaginationItem>
            <PaginationItem>
              <span className="px-2 text-xs text-muted-foreground tabular-nums">
                Page {node.page} of {node.totalPages}
              </span>
            </PaginationItem>
            <PaginationItem>
              <PaginationNext
                href="#"
                aria-disabled={node.page >= node.totalPages ? "true" : undefined}
                tabIndex={node.page >= node.totalPages ? -1 : undefined}
                className={node.page >= node.totalPages ? "pointer-events-none opacity-45" : undefined}
                onClick={(event) => {
                  event.preventDefault();
                  if (node.page < node.totalPages) {
                    triggerAction(`${node.intentPrefix ?? "page"}:${node.page + 1}`);
                  }
                }}
              />
            </PaginationItem>
          </PaginationContent>
        </Pagination>
      );
    case "AllocationBar": {
      const items = resolveA2uiAllocationItems(surface, node.items);
      if (!items?.length) return null;
      const total = items.reduce((sum, item) => sum + item.value, 0);
      if (total <= 0) return null;
      const label = readA2uiString(surface, node.label);
      return (
        <div
          data-slot="a2ui-allocation-bar"
          className="space-y-3 rounded-[12px] bg-foreground/[0.025] p-3.5 dark:bg-white/[0.035]"
        >
          {label ? (
            <p className="text-one-heading font-semibold text-foreground">{label}</p>
          ) : null}
          <div className="flex h-2 w-full gap-[3px] overflow-hidden rounded-full bg-foreground/[0.06]">
            {items.map((item, idx) => (
              <div
                key={`${item.name}-${idx}`}
                style={{ width: `${(item.value / total) * 100}%` }}
                className={cn(
                  "h-full rounded-full",
                  ALLOCATION_FILLS[idx % ALLOCATION_FILLS.length],
                )}
                title={`${item.name}: ${item.displayValue ?? `${Math.round((item.value / total) * 100)}%`}`}
              />
            ))}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-one-caption">
            {items.map((item, idx) => (
              <div key={`${item.name}-${idx}`} className="inline-flex items-center gap-1.5">
                <span className={cn("size-2 rounded-full", ALLOCATION_FILLS[idx % ALLOCATION_FILLS.length])} />
                <span className="font-normal text-foreground">{item.name}</span>
                <span className="font-semibold text-muted-foreground tabular-nums">
                  {item.displayValue ?? `${Math.round((item.value / total) * 100)}%`}
                </span>
              </div>
            ))}
          </div>
        </div>
      );
    }
    case "TimeSeriesChart": {
      const label = readA2uiString(surface, node.label) ?? "Trend";
      const points = resolveA2uiChartPoints(surface, node.points, 2);
      return points ? (
        <A2uiCharts label={label} unit={node.unit} delayed={node.delayed} points={points} />
      ) : null;
    }
    case "BarChart": {
      const label = readA2uiString(surface, node.label) ?? "Breakdown";
      const bars = resolveA2uiChartPoints(surface, node.bars, 1);
      return bars ? <A2uiBars label={label} unit={node.unit} bars={bars} /> : null;
    }
    case "LivePreviewFrame": {
      const title = humanizeA2uiCopy(readA2uiString(surface, node.title)) ?? "Private Browser";
      const statusText = humanizeA2uiCopy(readA2uiString(surface, node.statusText));
      const originLabel =
        node.origin && !node.origin.includes("sandbox.local")
          ? humanizeA2uiCopy(node.origin) ?? node.origin
          : "Private session";
      const root = surface.components.get("root");
      const card = root?.component === "SurfaceCard" && root.children.includes(node.id) ? root : null;
      const showOrigin = !card || humanizeA2uiCopy(readA2uiString(surface, card.subtitle)) !== originLabel;
      const showTitle = !card || humanizeA2uiCopy(readA2uiString(surface, card.title)) !== title;
      const phaseRole = resolveSemanticRoleClasses(
        node.phase === "completed"
          ? "success"
          : node.phase === "needs_owner" || node.phase === "halted"
            ? "warning"
            : "action",
      );
      const phaseLabel =
        node.phase === "running"
          ? "Working"
          : node.phase === "needs_owner"
            ? "Your turn"
            : node.phase === "halted"
              ? "Paused"
              : "Done";
      return (
        <div
          data-slot="a2ui-live-preview-frame"
          data-browser-phase={node.phase}
          className="min-w-0 space-y-2.5"
        >
          <AspectRatio
            ratio={16 / 10}
            className="overflow-hidden rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)]"
          >
            <div className="flex h-full w-full flex-col justify-between p-3">
              <div className="flex items-center justify-between gap-2">
                {showOrigin ? (
                  <span className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-[color:var(--app-card-border-standard)] bg-background/80 px-2.5 py-0.5 text-one-caption text-muted-foreground">
                    <Globe className="size-3 shrink-0" />
                    <span className="break-words">{originLabel}</span>
                  </span>
                ) : null}
                <Badge
                  variant="outline"
                  className={cn("ml-auto shrink-0 text-one-action", phaseRole.tile, phaseRole.border, phaseRole.glyph)}
                >
                  {phaseLabel}
                </Badge>
              </div>
              <div className="space-y-1">
                {showTitle ? <RowLabel className="break-words">{title}</RowLabel> : null}
                {statusText ? <RowDescription>{statusText}</RowDescription> : null}
              </div>
            </div>
          </AspectRatio>
          <div className="flex flex-wrap items-center gap-2">
            {node.openIntent ? (
              <Button
                type="button"
                size="compact"
                variant="default"
                data-a2ui-intent={node.openIntent}
                onClick={() => triggerAction(node.openIntent!)}
              >
                {node.phase === "needs_owner" ? "Take control" : "Open browser"}
              </Button>
            ) : null}
            {node.phase === "running" && node.haltIntent ? (
              <Button
                type="button"
                size="compact"
                variant="destructive"
                data-a2ui-intent={node.haltIntent}
                onClick={() => triggerAction(node.haltIntent!)}
              >
                Stop
              </Button>
            ) : null}
            {node.phase === "halted" && node.resumeIntent ? (
              <Button
                type="button"
                size="compact"
                variant="outline"
                data-a2ui-intent={node.resumeIntent}
                onClick={() => triggerAction(node.resumeIntent!)}
              >
                Resume agent
              </Button>
            ) : null}
          </div>
        </div>
      );
    }
    case "DocumentPreviewTile": {
      const fileName = readA2uiString(surface, node.fileName) ?? "Document.pdf";
      const subtitle = readA2uiString(surface, node.subtitle);
      const role = resolveSemanticRoleClasses("success");
      const lower = fileName.toLowerCase();
      const previewLabel = lower.endsWith(".pdf")
        ? "Preview PDF"
        : lower.endsWith(".csv")
          ? "Preview CSV"
          : "Preview";
      const extTag = lower.endsWith(".pdf")
        ? "PDF"
        : lower.endsWith(".csv")
          ? "CSV"
          : lower.endsWith(".md")
            ? "MD"
            : null;
      return (
        <div
          data-slot="a2ui-document-preview-tile"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] bg-foreground/[0.035] p-3.5 dark:bg-white/[0.045]"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div
              className={cn(
                "flex h-11 w-9 shrink-0 flex-col items-center justify-center rounded-[8px] border border-black/[0.08] bg-background shadow-[0_1px_3px_rgba(0,0,0,0.06)] dark:border-white/[0.1]",
              )}
            >
              <FileText className="size-3.5 text-muted-foreground" />
              {extTag ? (
                <span className="mt-0.5 text-[0.5rem] font-bold tracking-[0.04em] text-rose-600 dark:text-rose-400">
                  {extTag}
                </span>
              ) : null}
            </div>
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-one-label font-semibold text-foreground [overflow-wrap:anywhere]">
                  {fileName}
                </p>
                {node.badge ? (
                  <Badge variant="outline" className={cn("text-one-action", role.tile, role.border, role.glyph)}>
                    {node.badge}
                  </Badge>
                ) : null}
              </div>
              {subtitle ? (
                <p className="text-one-caption text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
                  {subtitle}
                </p>
              ) : null}
              {node.institutionBadge ? <A2uiInstitutionChip badge={node.institutionBadge} /> : null}
            </div>
          </div>
          {node.previewIntent ? (
            <Button
              type="button"
              size="compact"
              variant="secondary"
              data-a2ui-intent={node.previewIntent}
              onClick={() => triggerAction(node.previewIntent!)}
            >
              {previewLabel}
            </Button>
          ) : null}
        </div>
      );
    }
    default:
      return undefined;
  }
}
