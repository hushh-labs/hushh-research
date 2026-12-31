"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@hushh/morphy/ui/button";
import { MorphyCombobox } from "@hushh/morphy/ui/searchable-combobox";
import { SurfaceCard, SurfaceCardContent, SurfaceCardHeader, SurfaceCardTitle } from "@/components/app-ui/surfaces";
import { LongListEnd, useLongList } from "@/components/app-ui/long-list";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useCommerceSession } from "@/components/consent/use-commerce-session";
import { useSealedDisplay } from "@/lib/cache/use-sealed-display";
import { ROUTES } from "@/lib/navigation/routes";
import { money, searchShopping, shoppingCatalogs, type Catalog, type ProductQuery, type SearchResult } from "./shopping-client";

type Reading = { query: ProductQuery; result: SearchResult; rewardRate: string };
export function ProductSearch({ ownerId }: { ownerId: string }) {
  const { capture } = useCommerceSession("shopping-search");
  const [live, setLive] = useState<Reading | null>(null);
  const reading = useSealedDisplay(ownerId, "shopping-search", live);
  const [open, setOpen] = useState(false);
  const [catalogs, setCatalogs] = useState<Catalog[]>([]);
  const [catalogError, setCatalogError] = useState(false);
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [catalog, setCatalog] = useState("");
  const [product, setProduct] = useState("");
  const [budget, setBudget] = useState("");
  const [rate, setRate] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inflight = useRef(false);
  const page = useLongList(reading?.result.offers.length ?? 0, reading?.query.product);
  useEffect(() => {
    if (!open || catalogs.length) return;
    let active = true;
    const ownerCurrent = capture();
    const current = () => active && ownerCurrent();
    setCatalogError(false);
    shoppingCatalogs(current).then(list => {
      if (current()) {
        setCatalogs(list);
        setCatalog(value => list.some(c => c.id === value) ? value : (list[0]?.id ?? ""));
      }
    }).catch(() => { if (current()) setCatalogError(true); });
    return () => { active = false; };
  }, [capture, open, catalogs.length, catalogAttempt]);

  async function read(query: ProductQuery, rewardRate: string) {
    if (inflight.current) return;
    inflight.current = true;
    const current = capture();
    setOpen(false);
    setBusy(true);
    setError("");
    try {
      const result = await searchShopping(query, current);
      if (current()) setLive({ query, result, rewardRate });
    } catch {
      if (current()) setError("Could not verify the new prices.");
    } finally {
      inflight.current = false;
      setBusy(false);
    }
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!catalog || product.trim().length < 2) return;
    void read({ product: product.trim(), catalog, budget_cents: budget ? Math.round(Number(budget) * 100) : null }, rate);
  };
  const result = reading?.result;
  const basisPoints = Math.round((Number(reading?.rewardRate) || 0) * 100);
  return (
    <section aria-label="Product search" className="space-y-4">
      <SurfaceCard>
        <SurfaceCardHeader><SurfaceCardTitle>Compare a purchase</SurfaceCardTitle></SurfaceCardHeader>
        <SurfaceCardContent className="space-y-4">
          <p className="text-sm text-muted-foreground">Choose a retailer and a budget. Your Private Pod checks available variants.</p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => { setRate(live?.rewardRate ?? ""); setOpen(true); }} disabled={busy}>Search products</Button>
            <Button asChild variant="muted"><Link href={ROUTES.AGENT}>Ask Agent One</Link></Button>
          </div>
        </SurfaceCardContent>
      </SurfaceCard>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="bottom" contentDragDismiss={false} className="mx-auto max-w-2xl overflow-hidden">
          <SheetHeader><SheetTitle>Search products</SheetTitle><SheetDescription>Only product words go to the selected retailer.</SheetDescription></SheetHeader>
          <form onSubmit={submit} className="flex min-h-0 flex-col">
            <div className="min-h-0 space-y-4 overflow-y-auto px-4 py-2">
              <Label className="grid gap-2">Product<Input required minLength={2} maxLength={100} value={product} onChange={e => setProduct(e.target.value)} /></Label>
              <div className="space-y-2"><Label htmlFor="shopping-catalog">Retailer</Label>
                <MorphyCombobox id="shopping-catalog" aria-label="Retailer" value={catalog} onValueChange={setCatalog}
                  options={catalogs.map(c => ({ value: c.id, label: c.label }))} placeholder="Choose a retailer" disabled={!catalogs.length} />
                {catalogError && <Button type="button" variant="plain" onClick={() => setCatalogAttempt(v => v + 1)}>Retry retailer list</Button>}
              </div>
              <Label className="grid gap-2">Maximum price (USD)<Input type="number" min="0.01" step="0.01" max="1000000" placeholder="Optional" value={budget} onChange={e => setBudget(e.target.value)} /></Label>
              <Label className="grid gap-2">Your card reward (%)<Input type="number" min="0" max="100" step="0.01" placeholder="Optional" value={rate} onChange={e => setRate(e.target.value)} /></Label>
            </div>
            <SheetFooter><Button type="submit" disabled={!catalog || product.trim().length < 2 || busy}>Check prices</Button></SheetFooter>
          </form>
        </SheetContent>
      </Sheet>
      {(error || (busy && !reading)) && <p role="status" className="text-sm text-muted-foreground">{error || "Checking prices"}{error && reading ? " Showing the last check." : ""}</p>}
      {reading && result && <SurfaceCard>
        <SurfaceCardHeader><SurfaceCardTitle>{reading.query.product}</SurfaceCardTitle>
          <p className="text-sm text-muted-foreground">{reading.query.budget_cents ? "Up to " + money(reading.query.budget_cents) + " · " : ""}{result.source} · Checked {new Date(result.checkedAt).toLocaleString()}{result.partial ? " · Some listings unavailable" : ""}</p>
        </SurfaceCardHeader>
        <SurfaceCardContent className="space-y-4">
          {result.offers.length === 0 && <p>No available matches within these filters.</p>}
          <ul className="divide-y divide-border">{result.offers.slice(0, page.count).map(offer => {
            const reward = Math.round(offer.cents * basisPoints / 10000);
            return <li key={offer.url} className="space-y-1 py-3">
              {live ? <a href={offer.url} target="_blank" rel="noreferrer" className="font-medium underline">{offer.product}</a> :
                <span className="font-medium">{offer.product}</span>}
              <p className="text-sm">{offer.variant} · {money(offer.cents)}</p>
              {basisPoints > 0 && <p className="text-sm text-muted-foreground">Estimated reward {money(reward)} · {money(offer.cents - reward)} after rewards</p>}
            </li>;
          })}</ul>
          <LongListEnd shown={page.count} hasMore={page.hasMore} onMore={page.showMore} />
          {result.offers.length > 0 && <p className="text-xs text-muted-foreground">Before tax and shipping. Confirm the current price with the retailer.</p>}
          {live ? <Button variant="muted" disabled={busy} onClick={() => void read(live.query, live.rewardRate)}>Check again</Button> :
            <p className="text-sm text-muted-foreground">Saved price check. Search again for current retailer links.</p>}
        </SurfaceCardContent>
      </SurfaceCard>}
    </section>
  );
}
