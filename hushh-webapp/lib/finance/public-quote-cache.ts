import type { PublicStockQuote } from "@/lib/services/public-stock-quote";

const cachedQuotes = new Map<string, PublicStockQuote>();
const listeners = new Set<() => void>();

function normalizeSymbol(symbol: string | null | undefined): string {
  return String(symbol || "").trim().toUpperCase();
}

function isUsablePrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function parseQuoteEpoch(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Returns true when `candidate` should replace `current` without regressing a
 * symbol backwards to an older observation timestamp or a stale snapshot.
 */
export function isFresherPublicStockQuote(
  current: PublicStockQuote | null | undefined,
  candidate: PublicStockQuote | null | undefined,
): boolean {
  if (!candidate || !isUsablePrice(candidate.price)) return false;
  if (!current || !isUsablePrice(current.price)) return true;

  const currentTs = parseQuoteEpoch(current.quotedAt);
  const candidateTs = parseQuoteEpoch(candidate.quotedAt);

  if (candidateTs > 0 && currentTs > 0) {
    if (candidateTs > currentTs) return true;
    if (candidateTs < currentTs) return false;
    if (current.stale && !candidate.stale) return true;
    if (!current.stale && candidate.stale) return false;
    if (current.changePct === null && candidate.changePct !== null) return true;
    if (
      candidate.price !== current.price ||
      candidate.changePct !== current.changePct ||
      candidate.delayed !== current.delayed
    ) {
      return !candidate.stale;
    }
    return false;
  }

  if (candidateTs > 0 && currentTs === 0) return true;
  if (candidateTs === 0 && currentTs > 0) return !candidate.stale && current.stale;

  if (current.stale && !candidate.stale) return true;
  if (!current.stale && candidate.stale) return false;
  return (
    candidate.price !== current.price ||
    candidate.changePct !== current.changePct ||
    candidate.delayed !== current.delayed
  );
}

/**
 * Compare a candidate quote against an existing row's observed timestamp and
 * price so stale cache hits cannot overwrite a newer quote already displayed.
 */
export function isFresherThanRowQuote(params: {
  rowPrice: unknown;
  rowQuotedAt?: string | null;
  candidate: PublicStockQuote | null | undefined;
  sessionLive?: boolean;
}): boolean {
  const { rowPrice, rowQuotedAt, candidate, sessionLive = false } = params;
  if (!candidate || !isUsablePrice(candidate.price)) return false;
  if (!isUsablePrice(rowPrice)) return true;

  const candidateTs = parseQuoteEpoch(candidate.quotedAt);
  const rowTs = parseQuoteEpoch(rowQuotedAt);

  if (candidateTs > 0 && candidateTs >= rowTs) return true;
  if (sessionLive && !candidate.stale && (rowTs === 0 || candidateTs === 0 || candidateTs >= rowTs)) {
    return true;
  }
  return false;
}

export function peekCachedPublicStockQuote(symbol: string | null | undefined): PublicStockQuote | null {
  const normalized = normalizeSymbol(symbol);
  if (!normalized) return null;
  return cachedQuotes.get(normalized) ?? null;
}

export function getCachedPublicStockQuotesSnapshot(): Record<string, PublicStockQuote> {
  const out: Record<string, PublicStockQuote> = {};
  for (const [symbol, quote] of cachedQuotes.entries()) {
    out[symbol] = quote;
  }
  return out;
}

export function publishPublicStockQuotes(
  incoming: Record<string, PublicStockQuote> | PublicStockQuote[],
): void {
  const entries = Array.isArray(incoming) ? incoming : Object.values(incoming);
  let changed = false;
  for (const candidate of entries) {
    if (!candidate || !isUsablePrice(candidate.price)) continue;
    const symbol = normalizeSymbol(candidate.symbol);
    if (!symbol) continue;
    const normalized: PublicStockQuote = { ...candidate, symbol };
    const existing = cachedQuotes.get(symbol);
    if (isFresherPublicStockQuote(existing, normalized)) {
      cachedQuotes.set(symbol, normalized);
      changed = true;
    }
  }
  if (changed) {
    for (const listener of listeners) {
      listener();
    }
  }
}

export function subscribePublicStockQuotes(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function clearPublicStockQuoteCacheForTest(): void {
  cachedQuotes.clear();
}
