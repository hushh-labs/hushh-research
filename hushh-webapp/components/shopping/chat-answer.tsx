"use client";

import { useState } from "react";
import { ArrowUpRight, AudioLines, ChevronDown, RefreshCw } from "@/components/icons";
import { rewardCents } from "./card-offers";
import type { Comparison } from "./comparison";
import "./chat-answer.css";

export const dollars = (cents: number) =>
  (cents / 100).toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
  });

export function reading(data: Comparison, now = new Date()) {
  const rows = data.listings
    .filter(
      (row): row is typeof row & { cents: number } =>
        row.status === "available" &&
        Number.isSafeInteger(row.cents) &&
        (row.cents ?? 0) > 0,
    )
    .sort((a, b) => a.cents - b.cents || a.retailer.localeCompare(b.retailer));
  const day = now.toISOString().slice(0, 10);
  const cards = (data.cardOffers ?? [])
    .filter((card) => card.reviewed <= day && day < card.reviewUntil)
    .sort((a, b) => b.basisPoints - a.basisPoints);
  return { rows, cards };
}

export function ShoppingAnswer({
  data,
  refresh,
  busy = false,
  error,
  detailUrl = "/one/shopping?from=/agent",
}: {
  data?: Comparison;
  refresh?: () => void;
  busy?: boolean;
  error?: string;
  detailUrl?: string;
}) {
  const [tab, setTab] = useState<"stores" | "cards">("stores");
  const { rows, cards } = data ? reading(data) : { rows: [], cards: [] };
  const best = rows[0];
  return (
    <section
      className="sc-answer"
      aria-label="Headphone price comparison"
      aria-busy={busy}
    >
      <div className="sc-hero">
        <div className="sc-art" aria-hidden="true">
          <i className="sc-band" />
          <i className="sc-pad" />
          <i className="sc-shell" />
        </div>
        <div className="sc-identity">
          <span>
            <AudioLines size={14} /> Open-back headphones
          </span>
          <h3>
            Sennheiser
            <br />
            <strong>HD 600</strong>
          </h3>
          {best && (
            <p>
              From <b>{dollars(best.cents)}</b>
            </p>
          )}
        </div>
      </div>
      {data && (
        <>
          <div className="sc-tabs" aria-label="Comparison view">
            {(["stores", "cards"] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTab(t)}
                aria-pressed={tab === t}
              >
                {t === "stores" ? "Retailer prices" : "Card rewards"}
              </button>
            ))}
          </div>
          {tab === "stores" ? (
            <div className="sc-list">
              {rows.map((row) => (
                <a
                  key={row.retailer}
                  href={row.url}
                  target="_blank"
                  rel="noreferrer"
                >
                  <span>{row.retailer}</span>
                  <b>{dollars(row.cents)}</b>
                  <ArrowUpRight size={14} />
                </a>
              ))}
              {data.listings
                .filter((row) => row.status !== "available")
                .map((row) => (
                  <p key={row.retailer}>
                    {row.retailer} ·{" "}
                    {row.status === "sold_out" ? "Sold out" : "Unavailable"}
                  </p>
                ))}
              {!rows.length && <p>No verified price available.</p>}
            </div>
          ) : (
            <div className="sc-list">
              {best &&
                cards.map((card) => (
                  <a
                    key={card.id}
                    href={card.termsUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <span>
                      {card.name}
                      <small>
                        {card.issuer} · {card.basisPoints / 100}% on eligible
                        purchases
                      </small>
                    </span>
                    <b>{dollars(rewardCents(best.cents, card.basisPoints))}</b>
                    <ArrowUpRight size={14} />
                  </a>
                ))}
              {best && cards.length ? (
                <p>
                  Estimated cash back on {dollars(best.cents)}. Check
                  eligibility with the issuer.
                </p>
              ) : (
                <p>Current reward estimates unavailable.</p>
              )}
            </div>
          )}
          <p className="sc-stamp">
            Checked{" "}
            {new Date(data.checkedAt).toLocaleString(undefined, {
              dateStyle: "medium",
              timeStyle: "short",
            })}{" "}
            · Before tax and shipping
          </p>
        </>
      )}
      <div className="sc-actions">
        {refresh && (
          <button type="button" onClick={refresh} disabled={busy}>
            <RefreshCw size={14} />
            {busy ? "Checking…" : "Check live prices"}
          </button>
        )}
        <a href={detailUrl}>
          Full comparison <ChevronDown size={14} />
        </a>
      </div>
      {error && (
        <p className="sc-error" role="status">
          {error}
        </p>
      )}
    </section>
  );
}
