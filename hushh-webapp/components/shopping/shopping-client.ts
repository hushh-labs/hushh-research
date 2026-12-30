import { ApiService } from "@/lib/services/api-service";

export type Catalog = { id: string; label: string };
export type Offer = { product: string; variant: string; cents: number; retailer: string; url: string };
export type ProductQuery = { product: string; catalog: string; budget_cents: number | null };
export type SearchResult = { status: "found" | "no_match"; offers: Offer[]; source: string; checkedAt: string; partial: boolean };

async function podJson(path: string, init: RequestInit, current: () => boolean) {
  const response = await ApiService.ownerPodRequest(path, {
    ...init, cache: "no-store", signal: AbortSignal.timeout(15_000),
  }, false, undefined, undefined, current);
  if (!response.ok || !current()) throw new Error("Shopping unavailable");
  return response.json();
}
function httpsLink(value: unknown, host?: string): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && (!host || url.hostname === host);
  } catch {
    return false;
  }
}
export async function shoppingCatalogs(current: () => boolean): Promise<Catalog[]> {
  const { catalogs } = await podJson("shopping/catalogs", { method: "GET" }, current);
  if (!Array.isArray(catalogs) || !catalogs.length || catalogs.length > 100 ||
      !catalogs.every(c => typeof c?.id === "string" && typeof c?.label === "string")) throw new Error("Catalogs unavailable");
  return catalogs;
}
export async function searchShopping(query: ProductQuery, current: () => boolean): Promise<SearchResult> {
  const data = await podJson("shopping/search", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(query),
  }, current);
  if (!["found", "no_match"].includes(data.status) || !Array.isArray(data.offers) ||
      data.offers.length > 100 || !Number.isFinite(Date.parse(data.checkedAt)) || typeof data.source !== "string" ||
      !data.offers.every((o: Offer) => o && typeof o.product === "string" && typeof o.variant === "string" && o.retailer === data.source &&
        Number.isSafeInteger(o.cents) && o.cents > 0 && httpsLink(o.url, o.retailer))) throw new Error("Prices unavailable");
  return {
    status: data.status,
    source: data.source,
    checkedAt: data.checkedAt,
    offers: data.offers,
    partial: data.partial === true,
  };
}
export const money = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
