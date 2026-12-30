"use client";
import { useEffect, useState } from "react";
import { getCompanyLogoUrl } from "@/components/finance/shared/symbol-avatar";
import type { KaiHomeNewsItem } from "@/lib/services/api-service";
import { openExternalUrl } from "@/lib/utils/browser-navigation";
import { cn } from "@/lib/utils";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import marketBriefingStyles from "@/components/finance/shared/market-briefing.module.css";
function normalizeMarketSymbol(value: unknown) { return String(value || "").trim().toUpperCase(); }
function validArticleUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function formatHeadlinePublished(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() < 2000) return null;
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay && diffMs >= 0 && diffMs < 60_000) return "Just now";
  if (sameDay && diffMs >= 60_000 && diffMs < 3_600_000) {
    return `${Math.floor(diffMs / 60_000)}m ago`;
  }
  if (sameDay && diffMs >= 3_600_000 && diffMs < 86_400_000) {
    return `${Math.floor(diffMs / 3_600_000)}h ago`;
  }
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
    hour: "numeric",
    minute: "2-digit",
  });
}

function publisherFallbackInitials(sourceName: string | null | undefined, symbol?: string | null): string {
  const clean = String(sourceName || "").trim();
  if (clean && clean.toLowerCase() !== "market news") {
    const words = clean.split(/[\s/&.-]+/).filter(Boolean);
    if (words.length >= 2) {
      return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
    }
    return clean.slice(0, 2).toUpperCase();
  }
  const sym = normalizeMarketSymbol(symbol);
  if (sym && sym !== "MARKET" && sym !== "GENERAL" && sym !== "NEWS" && sym !== "MACRO") {
    return sym.slice(0, 3);
  }
  return "MN";
}

const NEWS_SYMBOL_ALIASES: Record<string, readonly string[]> = {
  AAPL: ["apple", "iphone", "ipad", "macbook", "tim cook"],
  AMZN: ["amazon", "aws", "prime video"],
  BA: ["boeing"],
  "BRK.B": ["berkshire", "berkshire hathaway", "warren buffett"],
  COST: ["costco"],
  CVX: ["chevron"],
  GOOGL: ["google", "alphabet", "youtube", "waymo"],
  JNJ: ["johnson & johnson", "johnson and johnson"],
  JPM: ["jpmorgan", "jp morgan", "chase"],
  META: ["meta platforms", "facebook", "instagram", "whatsapp"],
  MSFT: ["microsoft", "azure", "xbox", "copilot"],
  NFLX: ["netflix"],
  NVDA: ["nvidia", "geforce", "blackwell", "jensen huang"],
  TSLA: ["tesla", "cybertruck"],
  VOO: ["vanguard s&p 500"],
  XOM: ["exxon", "exxonmobil", "exxon mobil"],
};

function textMentionsNewsSymbol(text: string, symbol: string): boolean {
  const cleanSym = normalizeMarketSymbol(symbol);
  if (!cleanSym || !text) return false;
  if (cleanSym.length >= 2) {
    const escapedSym = cleanSym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[^A-Za-z0-9])${escapedSym}($|[^A-Za-z0-9])`).test(text)) {
      return true;
    }
  }
  const lowered = text.toLowerCase();
  const aliases = NEWS_SYMBOL_ALIASES[cleanSym] || [];
  return aliases.some((alias) => {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, "i").test(lowered);
  });
}

export function resolveRelevantNewsSymbol(row: KaiHomeNewsItem, preferredSymbol?: string | null): string | null {
  const title = String(row.title || "");
  const summary = String(row.summary || "");
  const combined = `${title} ${summary}`.trim();
  const preferred = normalizeMarketSymbol(preferredSymbol);
  if (preferred && preferred !== "ALL" && textMentionsNewsSymbol(combined, preferred)) {
    return preferred;
  }
  // Prefer a symbol directly mentioned in the headline over an incidental provider bucket tag
  for (const candidate of Object.keys(NEWS_SYMBOL_ALIASES)) {
    if (textMentionsNewsSymbol(title, candidate)) {
      return candidate;
    }
  }
  const raw = normalizeMarketSymbol(row.symbol);
  if (raw && raw !== "MARKET" && raw !== "GENERAL" && raw !== "NEWS" && raw !== "MACRO") {
    if (textMentionsNewsSymbol(combined, raw)) {
      return raw;
    }
  }
  return null;
}

export function shouldShowNewsCompanyLogo(row: KaiHomeNewsItem): boolean {
  const symbol = normalizeMarketSymbol(row.symbol);
  if (!symbol || symbol === "MARKET" || symbol === "GENERAL" || symbol === "NEWS" || symbol === "MACRO") {
    return false;
  }
  return textMentionsNewsSymbol(String(row.title || ""), symbol);
}

export function marketNewsImageUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (host === "s.yimg.com" && url.pathname === "/rz/stage/p/yahoo_finance_en-US_h_p_finance_2.png") return null;
    if (host === "chartmill.com" || host.endsWith(".chartmill.com")) return null;
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function marketNewsCoverSources(row: KaiHomeNewsItem, thumbnail = false): string[] {
  const articleImage = marketNewsImageUrl(row.image_url);
  const thumbnailImage = marketNewsImageUrl(row.image_thumbnail_url);
  const photos = thumbnail ? [thumbnailImage, articleImage] : [articleImage, thumbnailImage];
  const publisherLogo = marketNewsImageUrl(row.source_logo_url);
  const logo = shouldShowNewsCompanyLogo(row) ? getCompanyLogoUrl({ symbol: normalizeMarketSymbol(row.symbol) }) : null;
  return [...new Set([...photos, publisherLogo, logo].filter((url): url is string => Boolean(url)))];
}

export function OneMarketNewsCover({ row, className, thumbnail = false }: { row: KaiHomeNewsItem; index: number; className?: string; thumbnail?: boolean }) {
  const articleImage = marketNewsImageUrl(row.image_url);
  const thumbnailImage = marketNewsImageUrl(row.image_thumbnail_url);
  const logo = shouldShowNewsCompanyLogo(row) ? getCompanyLogoUrl({ symbol: normalizeMarketSymbol(row.symbol) }) : null;
  const publisherLogo = marketNewsImageUrl(row.source_logo_url);
  const [failedUrls, setFailedUrls] = useState<string[]>([]);
  const source = marketNewsCoverSources(row, thumbnail).find((url) => !failedUrls.includes(url));
  const isLogo = source === publisherLogo || source === logo;
  useEffect(() => { setFailedUrls([]); }, [articleImage, thumbnailImage, logo, publisherLogo]);
  return (
    <div className={cn("relative flex items-center justify-center overflow-hidden bg-muted text-muted-foreground", className || "h-[140px]")}>
      {source ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={source} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer"
          data-publisher-logo={isLogo ? "true" : undefined}
          className={isLogo ? "h-12 w-12 object-contain" : "h-full w-full object-cover"}
          onError={() => setFailedUrls((current) => [...current, source])} />
      ) : (
        <div
          data-news-fallback="true"
          aria-hidden="true"
          className="flex h-full w-full flex-col items-center justify-center bg-gradient-to-br from-muted to-muted/70 px-1.5 text-center"
        >
          <span className="text-sm font-semibold tracking-tight text-foreground/80">
            {publisherFallbackInitials(row.source_name, row.symbol)}
          </span>
        </div>
      )}
    </div>
  );
}

export function OneMarketNewsRow({ row, showSummary = false, className, activeSymbol }: {
  row: KaiHomeNewsItem;
  showSummary?: boolean;
  className?: string;
  activeSymbol?: string | null;
}) {
  const href = validArticleUrl(row.url);
  const published = formatHeadlinePublished(row.published_at);
  const displaySymbol = resolveRelevantNewsSymbol(row, activeSymbol);
  const showTickerBadge = Boolean(displaySymbol);
  const fullTimestamp = row.published_at ? new Date(row.published_at).toLocaleString() : undefined;

  return (
    <article className={cn(marketBriefingStyles.typography, "min-w-0 border-b border-border/60 last:border-b-0", className)}>
      <button
        type="button"
        disabled={!href}
        onClick={() => { if (href) openExternalUrl(href); }}
        className="group/news relative isolate flex min-h-11 w-full items-center gap-3 overflow-hidden rounded-sm px-3 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
      >
        <span className="min-w-0 flex-1">
          <span className={cn(marketBriefingStyles.newsTitle, "text-foreground transition-colors group-hover/news:text-[color:var(--one-link)]")}>{row.title}</span>
          <span className={cn(marketBriefingStyles.newsMetadata, "mt-1 flex flex-wrap items-center gap-1.5")}>
            {showTickerBadge ? (
              <span className="inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-foreground">
                {displaySymbol}
              </span>
            ) : null}
            <span className="min-w-0 break-words">{row.source_name?.trim() || "Market news"}</span>
            {published && <><span aria-hidden="true">·</span><time className="whitespace-nowrap" dateTime={row.published_at ?? undefined} title={fullTimestamp}>{published}</time></>}
          </span>
          {showSummary && row.summary ? (
            <span className="mt-1 break-words text-xs leading-4 text-muted-foreground">{row.summary}</span>
          ) : null}
        </span>
        <OneMarketNewsCover row={row} index={0} thumbnail className="h-14 w-14 shrink-0 rounded-lg [&_img]:!h-full [&_img]:!w-full [&_img]:object-cover [&_img[data-publisher-logo]]:!object-contain [&_img[data-publisher-logo]]:!p-3 sm:h-16 sm:w-16 sm:self-start" />
        <MaterialRipple variant="none" effect="fade" className="z-10" />
      </button>
    </article>
  );
}

export function OneMarketNewsBriefing({ rows, loading = false }: { rows: KaiHomeNewsItem[]; loading?: boolean }) {
  const stories = [...rows]
    .sort((a, b) => {
      const ta = a.published_at ? Date.parse(a.published_at) : 0;
      const tb = b.published_at ? Date.parse(b.published_at) : 0;
      return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
    })
    .slice(0, 4);
  const showSummaries = stories.some((story) => Boolean(story.summary));
  if (!stories.length && loading) return (
    <div className={cn(marketBriefingStyles.typography, "grid sm:grid-cols-2 sm:gap-x-6")} role="status" aria-label="Loading market news" aria-busy="true">
      {[0, 1, 2, 3].map((slot) => (
        <div key={slot} className="flex items-center gap-3 border-b border-border/60 py-2 last:border-b-0 sm:[&:nth-last-child(2)]:border-b-0">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="h-3 w-11/12 animate-pulse rounded bg-muted" />
            <div className="h-3 w-7/12 animate-pulse rounded bg-muted" />
          </div>
          <div className="h-14 w-14 shrink-0 animate-pulse rounded-lg bg-muted sm:h-16 sm:w-16" />
        </div>
      ))}
    </div>
  );
  if (!stories.length) return <p className="py-4 text-sm text-muted-foreground">Headlines will appear here when a market source is available.</p>;
  return (
    <div className={cn(marketBriefingStyles.typography, "grid sm:grid-cols-2 sm:gap-x-6")}>
      {stories.map((row) => (
        <OneMarketNewsRow key={row.url} row={row} showSummary={showSummaries} className="sm:[&:nth-last-child(2)]:border-b-0" />
      ))}
    </div>
  );
}
