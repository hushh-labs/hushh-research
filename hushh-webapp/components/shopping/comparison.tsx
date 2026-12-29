"use client";

import { useEffect, useState, type ReactNode, type FormEvent } from "react";
import {
  IssuerOffers,
  ConnectAccounts,
  rewardCents,
  type OfferConnections,
  type IssuerOffer,
} from "./card-offers";
import { SubscriptionProposal } from "./subscription-proposal";
import { SharingPlanEditor, type SharingPlan } from "./sharing-plan";
import "./comparison.css";

export type Listing = {
  retailer: string;
  url: string;
  status: string;
  cents?: number;
};
export type Comparison = {
  cardOffers?: IssuerOffer[];
  model: string;
  upc: string;
  checkedAt: string;
  listings: Listing[];
};
export type RequestRow = {
  id: string;
  sliceName: string;
  buyerLabel?: string | null;
  buyerUserId?: string | null;
  scopeHandle?: string | null;
  priceCents?: number;
  currency?: string;
  message?: string | null;
  durationDays?: number;
  status: string;
  createdAt?: string;
  resolvedAt?: string | null;
  latestEnvelopeId?: string | null;
};
type Reward = {
  retailer: string;
  label: string;
  cents: number;
  price: number;
  checkedAt: string;
};
type Props = {
  connections?: OfferConnections;
  initial?: Comparison;
  refresh?: () => Promise<Comparison>;
  requests?: RequestRow[];
  accountState: "offline" | "loading" | "ready" | "error";
  refreshRequests?: () => void;
  subscriptionRecords?: ReactNode;
  renderTerms?: (id: string) => ReactNode;
};
const usd = (cents: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
    cents / 100,
  );
const stamp = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });

export function ShoppingComparison({
  connections,
  initial,
  refresh,
  requests = [],
  accountState,
  refreshRequests,
  renderTerms,
  subscriptionRecords,
}: Props) {
  const [data, setData] = useState(initial);
  const [tab, setTab] = useState<"compare" | "activity">("compare");
  const [rewards, setRewards] = useState<Reward[]>([]);
  const [privatePlan, setPrivatePlan] = useState<SharingPlan>();
  const [editing, setEditing] = useState("");
  const [reviewId, setReviewId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [events, setEvents] = useState<{ time: string; label: string }[]>([]);
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    if (!data) return;
    const deadlines = [
      Date.parse(data.checkedAt) + 15 * 60 * 1000,
      ...(data.cardOffers ?? []).map((offer) => Date.parse(offer.reviewUntil)),
    ].filter((expires) => expires > clock);
    if (!deadlines.length) return;
    const delay = Math.min(...deadlines) - Date.now();
    const timer = window.setTimeout(
      () => setClock(Date.now()),
      Math.max(1, Math.min(delay, 2_147_483_647)),
    );
    return () => window.clearTimeout(timer);
  }, [data, clock]);
  function log(label: string) {
    setEvents((prev) =>
      [{ time: new Date().toISOString(), label }, ...prev].slice(0, 50),
    );
  }
  async function update() {
    if (!refresh || busy) return;
    setBusy(true);
    setError("");
    setEditing("");
    try {
      const next = await refresh();
      setData(next);
      setClock(Date.now());
      setRewards([]);
      log("Checked retailer listings");
    } catch {
      setData(undefined);
      setRewards([]);
      setError(
        "Prices could not be checked. Try again when your vault and connection are available.",
      );
    } finally {
      setBusy(false);
    }
  }
  const ranked = (data?.listings ?? [])
    .flatMap((row) => {
      if (row.status !== "available" || row.cents === undefined) return [];
      const price = row.cents;
      const eligible = rewards.filter(
        (r) =>
          r.retailer === row.retailer &&
          r.price === price &&
          r.checkedAt === data?.checkedAt,
      );
      const best = eligible.reduce<Reward | undefined>(
        (a, b) => (!a || b.cents > a.cents ? b : a),
        undefined,
      );
      return [{ ...row, price, reward: best, net: price - (best?.cents ?? 0) }];
    })
    .sort(
      (a, b) =>
        a.net - b.net ||
        a.price - b.price ||
        a.retailer.localeCompare(b.retailer),
    );
  const winner = ranked[0];
  const tied = ranked.filter((row) => row.net === winner?.net);
  const old = data && clock - Date.parse(data.checkedAt) >= 15 * 60 * 1000;
  const accountRows = requests;
  const pending = accountRows.filter((r) => r.status === "pending");
  function saveReward(
    event: FormEvent<HTMLFormElement>,
    row: (typeof ranked)[number],
  ) {
    event.preventDefault();
    if (!data) return;
    const form = new FormData(event.currentTarget);
    const label = String(form.get("method") ?? "").trim();
    const raw = String(form.get("amount") ?? "");
    if (!label || !/^\d+(\.\d{1,2})?$/.test(raw)) return;
    const cents = Math.round(Number(raw) * 100);
    if (!Number.isSafeInteger(cents) || cents > row.price) return;
    setRewards((prev) => [
      ...prev.filter(
        (r) => !(r.retailer === row.retailer && r.label === label),
      ),
      {
        retailer: row.retailer,
        label,
        cents,
        price: row.price,
        checkedAt: data.checkedAt,
      },
    ]);
    setEditing("");
    log("Updated a private payment comparison");
  }
  return (
    <section className="sp" aria-label="Shopping comparison">
      <header className="sp-top">
        <span className="sp-brand">
          <i aria-hidden="true">◒</i> Agent One
        </span>
        <nav aria-label="Shopping views">
          {(["compare", "activity"] as const).map((t) => (
            <button key={t} aria-pressed={tab === t} onClick={() => setTab(t)}>
              {t === "compare" ? "Compare" : "Activity"}
            </button>
          ))}
        </nav>
      </header>
      {tab === "compare" ? (
        <>
          <header className="sp-intro">
            <p className="sp-label">Shopping comparison</p>
            <h1>
              Sennheiser HD 600<span>.</span>
            </h1>
            <p>
              Compare retail prices, check issuer offers, and see what each card
              could earn on this purchase.
            </p>
          </header>
          <div className="sp-grid">
            <div>
              <section className="sp-result" aria-live="polite">
                <p className="sp-label">
                  {winner
                    ? old || !refresh
                      ? "Lowest recorded estimate"
                      : "Lowest estimated cost"
                    : "Retailer check"}
                </p>
                {winner ? (
                  <>
                    <strong>{usd(winner.net)}</strong>
                    <p>
                      {tied.length > 1
                        ? tied.map((x) => x.retailer).join(" and ") + " tie"
                        : winner.retailer}
                      {winner.reward
                        ? " with " + winner.reward.label
                        : " at listed price"}
                    </p>
                  </>
                ) : (
                  <>
                    <h2>
                      {busy
                        ? "Checking prices…"
                        : data
                          ? "No verified price"
                          : "Ready to compare"}
                    </h2>
                    <p>
                      Only matching, available variants can enter the ranking.
                    </p>
                  </>
                )}
                <span className="sp-foot">Before tax and shipping · USD</span>
              </section>
              {data &&
                winner &&
                (() => {
                  const lowest = ranked.reduce((a, b) =>
                    a.price <= b.price ? a : b,
                  );
                  const offers = (data.cardOffers ?? []).filter(
                    (o) => Date.parse(o.reviewUntil) > clock,
                  );
                  return (
                    <IssuerOffers
                      offers={offers}
                      price={lowest.price}
                      bestNet={winner.net}
                      store={lowest.retailer}
                      connections={connections}
                      log={log}
                      onOwned={(offer) => {
                        const label = offer.issuer + " " + offer.name;
                        setRewards((prev) => [
                          ...prev.filter((x) => x.label !== label),
                          ...ranked.map((r) => ({
                            retailer: r.retailer,
                            label,
                            cents: rewardCents(r.price, offer.basisPoints),
                            price: r.price,
                            checkedAt: data.checkedAt,
                          })),
                        ]);
                        log("Applied existing card rate · " + label);
                      }}
                    />
                  );
                })()}
              <div className="sp-sectionhead">
                <h2>Retailer quotes</h2>
                {refresh && (
                  <button onClick={update} disabled={busy}>
                    {busy
                      ? "Checking…"
                      : data
                        ? "Refresh prices"
                        : "Check live prices"}
                  </button>
                )}
              </div>
              {error && <p role="alert">{error}</p>}
              {data && (
                <p className="sp-note">
                  Checked {stamp(data.checkedAt)}
                  {old ? " · Recheck at the store before buying." : ""}
                </p>
              )}
              {ranked.map((row) => (
                <article key={row.retailer} className="sp-row">
                  <div className="sp-line">
                    <a
                      href={row.url}
                      target="_blank"
                      rel="noreferrer"
                      onClick={() => log("Opened a retailer listing")}
                    >
                      {row.retailer} ↗
                    </a>
                    <b>{usd(row.price)}</b>
                  </div>
                  <div className="sp-line">
                    <span className="sp-note">
                      {row.reward
                        ? row.reward.label +
                          " · " +
                          usd(row.reward.cents) +
                          " expected back"
                        : "No existing-card reward applied"}
                    </span>
                    <button
                      aria-expanded={editing === row.retailer}
                      onClick={() =>
                        setEditing(editing === row.retailer ? "" : row.retailer)
                      }
                    >
                      My existing card
                    </button>
                  </div>
                  {editing === row.retailer && (
                    <div className="sp-expand">
                      {rewards
                        .filter((r) => r.retailer === row.retailer)
                        .map((r) => (
                          <div className="sp-line" key={r.label}>
                            <span>
                              {r.label} · {usd(r.cents)} back
                            </span>
                            <button
                              onClick={() =>
                                setRewards((prev) =>
                                  prev.filter((x) => x !== r),
                                )
                              }
                            >
                              Remove
                            </button>
                          </div>
                        ))}
                      <form onSubmit={(e) => saveReward(e, row)}>
                        <label>
                          Payment nickname
                          <input
                            required
                            name="method"
                            maxLength={40}
                            autoComplete="off"
                            placeholder="Card nickname"
                          />
                        </label>
                        <label>
                          Eligible cash reward (USD)
                          <input
                            required
                            name="amount"
                            type="number"
                            step=".01"
                            min="0"
                            max={row.price / 100}
                            placeholder="0.00"
                          />
                        </label>
                        <p className="sp-note">
                          Enter the amount supported by your issuer’s terms for
                          this store, including any cap or activation
                          requirement. Stays in this tab.
                        </p>
                        <button className="sp-primary">Apply reward</button>
                      </form>
                    </div>
                  )}
                </article>
              ))}
              {data?.listings
                .filter((row) => row.status !== "available")
                .map((row) => (
                  <div className="sp-row sp-line" key={row.retailer}>
                    <a href={row.url} target="_blank" rel="noreferrer">
                      {row.retailer} ↗
                    </a>
                    <span>
                      {row.status === "sold_out"
                        ? "Sold out"
                        : "Price unavailable"}
                    </span>
                  </div>
                ))}
              {winner && (
                <details className="sp-details">
                  <summary>See the math</summary>
                  {ranked.map((r) => (
                    <p key={r.retailer}>
                      {r.retailer}: {usd(r.price)} − {usd(r.reward?.cents ?? 0)}{" "}
                      expected reward = <b>{usd(r.net)}</b>
                    </p>
                  ))}
                  <p>
                    Buyer compensation is separate. Store and issuer terms
                    determine your final cost.
                  </p>
                </details>
              )}
            </div>
            <details className="sp-account-disclosure"><summary>Accounts &amp; earnings</summary><aside>
              <ConnectAccounts connections={connections} log={log} />
              <SubscriptionProposal signedIn={Boolean(connections)} />
              {subscriptionRecords}
              <SharingPlanEditor
                key={
                  connections && connections.saved === null
                    ? "loading"
                    : "ready"
                }
                initial={connections?.plan ?? privatePlan}
                save={
                  connections
                    ? connections.savePlan
                    : async (plan) => setPrivatePlan(plan)
                }
                online={Boolean(connections)}
                log={log}
              />
              <section className="sp-aside">
                <p className="sp-label">Optional sharing</p>
                <h2>Buyer requests</h2>
                {accountState === "offline" ? (
                  <p>
                    Sign in to Agent One to check the buyer, scope, price and
                    status of a real request.
                  </p>
                ) : accountState === "error" ? (
                  <p role="status">Your requests could not be loaded.</p>
                ) : accountState === "loading" ? (
                  <p>Checking your private inbox…</p>
                ) : pending.length === 0 ? (
                  <p>No pending buyer requests in your inbox.</p>
                ) : (
                  pending.map((r) => (
                    <details key={r.id}>
                      <summary>
                        {r.buyerLabel || "Buyer"} · Review request
                      </summary>
                      <dl>
                        <dt>Requested information</dt>
                        <dd>{r.sliceName}</dd>
                        <dt>Recipient account</dt>
                        <dd>{r.buyerUserId || "Unconfirmed"}</dd>
                        <dt>Purpose stated by buyer</dt>
                        <dd>{r.message || "Unspecified"}</dd>
                        <dt>Requested term</dt>
                        <dd>
                          {r.durationDays
                            ? r.durationDays + " days"
                            : "Check in Guardian"}
                        </dd>
                        <dt>Requested price</dt>
                        <dd>
                          {r.currency === "USD" && r.priceCents !== undefined
                            ? usd(r.priceCents)
                            : "Check in Guardian"}
                        </dd>
                      </dl>
                      <p>
                        Guardian verifies the scope, fees and final terms before
                        you decide. A request is not a payment.
                      </p>
                      {renderTerms && (
                        <button
                          onClick={() =>
                            setReviewId(reviewId === r.id ? "" : r.id)
                          }
                          aria-expanded={reviewId === r.id}
                        >
                          Check net compensation
                        </button>
                      )}
                      {reviewId === r.id && renderTerms?.(r.id)}
                      <a
                        href={
                          "/one/consent?requestId=" + encodeURIComponent(r.id)
                        }
                      >
                        Open Consent Guardian →
                      </a>
                    </details>
                  ))
                )}
                {refreshRequests && (
                  <button onClick={refreshRequests}>Check inbox</button>
                )}
              </section>
              <section className="sp-aside sp-plain">
                <h2>What stays private</h2>
                <p>
                  Comparing prices and entering a card reward gives no buyer
                  access. A purchase or payout requires separate evidence.
                </p>
                <details className="sp-details">
                  <summary>How sharing works</summary>
                  <p>
                    Read the buyer’s name, requested facts, purpose, duration,
                    and net terms before deciding in Consent Guardian. A price
                    check never authorizes sharing.
                  </p>
                </details>
              </section>
            </aside></details>
          </div>
        </>
      ) : (
        <>
          <header className="sp-intro">
            <p className="sp-label">Shopping activity</p>
            <h1>
              Your activity<span>.</span>
            </h1>
          </header>
          <h2>This session</h2>
          {!events.length && <p>No actions recorded in this tab yet.</p>}
          {events.map((e, i) => (
            <div className="sp-row sp-line" key={i}>
              <b>{e.label}</b>
              <time>{stamp(e.time)}</time>
            </div>
          ))}
          <h2>Account records</h2>
          {accountState !== "ready" ? (
            <p>
              {accountState === "error"
                ? "Account history unavailable."
                : "Open your authenticated inbox to view sharing records."}
            </p>
          ) : accountRows.length === 0 ? (
            <p>No sharing records in your inbox.</p>
          ) : (
            accountRows.map((r) => (
              <div className="sp-row" key={r.id}>
                <b>{r.sliceName}</b>
                <p>
                  {r.buyerLabel} · {r.status}
                  {r.latestEnvelopeId ? " · Delivery recorded" : ""}
                </p>
                <a href={"/one/consent?requestId=" + encodeURIComponent(r.id)}>
                  Inspect record →
                </a>
              </div>
            ))
          )}
        </>
      )}
    </section>
  );
}
