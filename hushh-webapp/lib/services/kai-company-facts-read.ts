import type { KaiMarketCompanyFacts } from "@/lib/services/api-service";

const COMPANY_FACTS_TTL_MS = 15 * 60_000;
const MAX_CACHED_FACTS = 512;
const companyFactsCache = new Map<string, { facts: KaiMarketCompanyFacts; expiresAt: number }>();

function cacheKey(symbol: string, market?: "US" | "IN"): string {
  return `${market ?? "US"}:${symbol.trim().toUpperCase()}`;
}

function rememberFact(key: string, facts: KaiMarketCompanyFacts) {
  companyFactsCache.delete(key);
  companyFactsCache.set(key, {
    facts,
    expiresAt: Date.now() + (facts.unavailable ? 2 * 60_000 : COMPANY_FACTS_TTL_MS),
  });
  if (companyFactsCache.size > MAX_CACHED_FACTS) {
    const oldest = companyFactsCache.keys().next().value;
    if (oldest) companyFactsCache.delete(oldest);
  }
}

/** Bounded page batching with 15m client cache; transport/auth remain with ApiService on web/native. */
export async function readKaiCompanyFacts(
  data: { userId: string; symbols: string[]; market?: "US" | "IN"; signal?: AbortSignal },
  authToken: string,
  request: (path: string, options: RequestInit) => Promise<Response>,
): Promise<Record<string, KaiMarketCompanyFacts>> {
  const unique = [...new Set(data.symbols.map((sym) => String(sym || "").trim().toUpperCase()).filter(Boolean))].slice(0, 24);
  const now = Date.now();
  const facts: Record<string, KaiMarketCompanyFacts> = {};
  const missing: string[] = [];

  for (const symbol of unique) {
    const entry = companyFactsCache.get(cacheKey(symbol, data.market));
    if (entry && entry.expiresAt > now) {
      facts[symbol] = entry.facts;
    } else {
      missing.push(symbol);
    }
  }
  if (missing.length === 0) {
    data.signal?.throwIfAborted();
    return facts;
  }

  const chunks = Array.from({ length: Math.ceil(missing.length / 8) }, (_, index) => missing.slice(index * 8, index * 8 + 8));
  const results = await Promise.allSettled(chunks.map(async symbols => {
    const query = new URLSearchParams({ symbols: symbols.join(","), ...(data.market === "IN" ? { market: data.market } : {}) });
    const response = await request(`/api/finance/market/company-facts/${encodeURIComponent(data.userId)}?${query}`, {
      method: "GET", signal: data.signal,
      headers: { Authorization: `Bearer ${authToken}` },
    });
    if (!response.ok) throw new Error(`Company facts unavailable: ${response.status}`);
    return (await response.json()).facts as Record<string, KaiMarketCompanyFacts>;
  }));
  data.signal?.throwIfAborted();
  results.forEach((result, index) => {
    if (result.status === "fulfilled" && result.value) {
      for (const [sym, item] of Object.entries(result.value)) {
        const cleanSym = sym.trim().toUpperCase();
        facts[cleanSym] = item;
        rememberFact(cacheKey(cleanSym, data.market), item);
      }
    } else {
      for (const symbol of chunks[index] ?? []) {
        const fallback = { symbol, unavailable: true };
        facts[symbol] = fallback;
        rememberFact(cacheKey(symbol, data.market), fallback);
      }
    }
  });
  return facts;
}
