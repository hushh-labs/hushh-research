"use client";

import { ShoppingBuyerRequests } from "./buyer-requests";
import { useState, type FormEvent } from "react";
import Link from "next/link";
import { apiJson } from "@/lib/services/api-client";
import { SubscriptionProposal } from "./subscription-proposal";
import { rewardCents, type IssuerOffer } from "./card-offers";
import "./product-search.css";

type Offer = {
  product: string;
  variant: string;
  cents: number;
  retailer: string;
  url: string;
};
type Result = {
  status: string;
  source?: string;
  checkedAt?: string;
  offers?: Offer[];
  cardOffers?: IssuerOffer[];
  partial?: boolean;
};
const money = (cents: number) =>
  (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const catalogs = {
  monitors: "Mobile Pixels · Monitors",
  keyboards: "Keychron · Keyboards",
  kitchen: "Fellow · Kitchen",
  coffee: "Hario · Coffee",
  audio: "Apos · Audio",
  shoes: "Allbirds · Shoes",
};

export function ProductSearch({ token }: { token: string | null }) {
  const [term, setTerm] = useState("");
  const [catalog, setCatalog] = useState("monitors");
  const [budget, setBudget] = useState("");
  const [result, setResult] = useState<Result>();
  const [loading, setLoading] = useState(false);
  const [card, setCard] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!token || loading) return;
    setLoading(true);
    setResult(undefined);
    setCard("");
    try {
      setResult(
        await apiJson<Result>("/api/one/shopping/search", {
          method: "POST",
          cache: "no-store",
          headers: {
            Authorization: "Bearer " + token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            product: term.trim(),
            catalog,
            budget_cents: budget ? Math.round(Number(budget) * 100) : null,
          }),
        }),
      );
    } catch {
      setResult({ status: "unavailable" });
    } finally {
      setLoading(false);
    }
  }
  const day = new Date().toISOString().slice(0, 10);
  const cards = (result?.cardOffers ?? []).filter(
    (c) => c.reviewed <= day && day < c.reviewUntil,
  );
  const rate = cards.find((c) => c.id === card);
  return (
    <section className="one-product-search" aria-label="Product search">
      <h2>Shop with Agent One</h2>
      <p>
        Search one catalog for current prices, or{" "}
        <Link href="/agent">ask Agent One to compare stores</Link> for any
        product.
      </p>
      <form onSubmit={submit}>
        <fieldset
          disabled={loading || !token}
          onChange={() => setResult(undefined)}
        >
          <label>
            Product
            <input
              required
              minLength={2}
              maxLength={100}
              value={term}
              onChange={(e) => setTerm(e.target.value)}
              placeholder="Product name or model"
            />
          </label>
          <fieldset className="catalog-options">
            <legend>Catalog</legend>
            {Object.entries(catalogs).map(([id, name]) => (
              <label key={id}>
                <input
                  type="radio"
                  name="retailer"
                  value={id}
                  checked={catalog === id}
                  onChange={() => setCatalog(id)}
                />
                {name}
              </label>
            ))}
          </fieldset>
          <label>
            Maximum price (USD)
            <input
              type="number"
              min="0.01"
              step="0.01"
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
              placeholder="Optional"
            />
          </label>
          <button type="submit">
            {loading ? "Checking prices…" : "Check prices"}
          </button>
        </fieldset>
      </form>
      <div role="status">
        {!token
          ? "Unlock your vault to search."
          : loading
            ? "Checking the selected retailer…"
            : result?.status === "invalid_request"
              ? "Enter a product name or model and a positive budget."
              : result?.status === "no_match"
                ? "No available matches within these filters."
                : result?.status === "unavailable"
                  ? "Prices could not be verified. Try again or continue in chat."
                  : ""}
      </div>
      {result?.checkedAt && (
        <p>
          Checked {new Date(result.checkedAt).toLocaleString()} ·{" "}
          {result.source} · Before tax and shipping
          {result.partial ? " · Some listings unavailable" : ""}
        </p>
      )}
      {!!result?.offers?.length && (
        <>
          {cards.length > 0 && (
            <fieldset className="catalog-options">
              <legend>Estimate card rewards</legend>
              <label>
                <input
                  type="radio"
                  name="reward"
                  checked={!card}
                  onChange={() => setCard("")}
                />
                No estimate
              </label>
              {cards.map((c) => (
                <label key={c.id}>
                  <input
                    type="radio"
                    name="reward"
                    checked={card === c.id}
                    onChange={() => setCard(c.id)}
                  />
                  {c.issuer} {c.name}
                </label>
              ))}
            </fieldset>
          )}
          <ul>
            {result.offers.map((o) => (
              <li key={o.url}>
                <a href={o.url} rel="noreferrer" target="_blank">
                  {o.product}
                </a>
                <span>
                  {o.variant} · {money(o.cents)}
                </span>
                {rate && (
                  <span>
                    Estimated reward{" "}
                    {money(rewardCents(o.cents, rate.basisPoints))} ·{" "}
                    <a href={rate.termsUrl} rel="noreferrer" target="_blank">
                      Issuer terms
                    </a>
                  </span>
                )}
              </li>
            ))}
          </ul>
          <SubscriptionProposal signedIn />
        </>
      )}
      {token && <ShoppingBuyerRequests key={token} token={token} />}
    </section>
  );
}
