"use client";

import type { SharingPlan } from "./sharing-plan";
import { useState } from "react";

export type IssuerOffer = {
  id: string;
  issuer: string;
  name: string;
  basisPoints: number;
  annualFeeCents: number;
  termsUrl: string;
  reviewed: string;
  reviewUntil: string;
};
export type OfferConnections = {
  connectBank: () => Promise<"connected" | "exited">;
  saved: string[] | null;
  plan?: SharingPlan;
  savePlan?: (plan: SharingPlan) => Promise<void>;
  saveInterest: (id: string, selected: boolean) => Promise<void>;
};
const money = (cents: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
    cents / 100,
  );
export const rewardCents = (price: number, rate: number) =>
  Math.floor((price * rate + 5000) / 10000);

export function IssuerOffers({
  offers,
  price,
  bestNet,
  store,
  onOwned,
  log,
  connections,
}: {
  offers: IssuerOffer[];
  price: number;
  bestNet: number;
  store: string;
  onOwned: (offer: IssuerOffer) => void;
  log: (label: string) => void;
  connections?: OfferConnections;
}) {
  const [opened, setOpened] = useState("");
  const [saved, setSaved] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const selected = connections ? (connections.saved ?? []) : saved;
  async function toggle(offer: IssuerOffer) {
    if (pending) return;
    const next = !selected.includes(offer.id);
    setPending(true);
    setMessage("");
    try {
      if (connections) await connections.saveInterest(offer.id, next);
      else
        setSaved((old) =>
          next ? [...old, offer.id] : old.filter((x) => x !== offer.id),
        );
      const action = next ? "Saved card interest" : "Removed card interest";
      log(action + " · " + offer.issuer + " " + offer.name);
      setMessage(
        connections
          ? "Private vault updated."
          : "Updated for this preview session.",
      );
    } catch {
      setMessage("Could not update private preferences. Try again.");
    } finally {
      setPending(false);
    }
  }
  return (
    <section className="sp-issuer">
      <p className="sp-label">Card offers</p>
      <h2>What could a new card earn?</h2>
      <p className="sp-note">
        Estimates on {money(price)} at {store}, if approved and used for this
        eligible purchase. Interest can outweigh rewards.
      </p>
      {!offers.length && <p>Current issuer terms are unavailable.</p>}
      {[...offers]
        .sort(
          (a, b) =>
            Number(selected.includes(b.id)) - Number(selected.includes(a.id)),
        )
        .map((offer) => {
          const back = rewardCents(price, offer.basisPoints);
          const delta = bestNet - (price - back);
          const expanded = opened === offer.id;
          return (
            <article className="sp-offer" key={offer.id}>
              <div className="sp-line">
                <div>
                  <p className="sp-label">{offer.issuer}</p>
                  <h3>{offer.name}</h3>
                  {selected.includes(offer.id) && (
                    <small>Saved privately</small>
                  )}
                </div>
                <div className="sp-amount">
                  {money(back)}
                  <small>est. cash back</small>
                </div>
              </div>
              <div className="sp-line">
                <span className="sp-note">
                  {offer.basisPoints / 100}% on eligible purchases ·{" "}
                  {money(offer.annualFeeCents)} annual fee
                </span>
                <button
                  aria-expanded={expanded}
                  onClick={() => {
                    setOpened(expanded ? "" : offer.id);
                    setMessage("");
                  }}
                >
                  {" "}
                  {expanded ? "Close details" : "Compare card"}{" "}
                </button>
              </div>
              {expanded && (
                <div className="sp-expand">
                  <b>{money(price - back)} estimated cost after rewards</b>
                  <p>
                    {delta > 0
                      ? money(delta) + " below"
                      : delta < 0
                        ? money(-delta) + " above"
                        : "Equal to"}{" "}
                    your best current estimate
                    {delta === 0 ? "" : " with the payment information entered"}
                    .
                  </p>
                  <p className="sp-note">
                    Issuer terms checked {offer.reviewed}. Approval, activation
                    and timing depend on the issuer. Welcome bonuses are
                    excluded.
                  </p>
                  <div className="sp-actions">
                    <a
                      className="sp-cta"
                      href={offer.termsUrl}
                      target="_blank"
                      rel="noreferrer"
                      onClick={() =>
                        log("Opened public issuer terms · " + offer.issuer)
                      }
                    >
                      View offer at {offer.issuer} ↗
                    </a>
                    <button onClick={() => onOwned(offer)}>
                      I already have this card
                    </button>
                    <button
                      disabled={
                        pending ||
                        Boolean(connections && connections.saved === null)
                      }
                      aria-pressed={selected.includes(offer.id)}
                      onClick={() => void toggle(offer)}
                    >
                      {selected.includes(offer.id)
                        ? "Remove private interest"
                        : "Save interest privately"}
                    </button>
                  </div>
                  <p className="sp-note">
                    The issuer link carries no lead or referral ID. Saving
                    interest does not send it to the bank.
                  </p>
                  <p role="status">{message}</p>
                </div>
              )}
            </article>
          );
        })}
    </section>
  );
}

export function ConnectAccounts({
  connections,
  log,
}: {
  connections?: OfferConnections;
  log: (label: string) => void;
}) {
  const [panel, setPanel] = useState<"card" | "bank" | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  async function openBank() {
    if (!connections || busy) return;
    setBusy(true);
    setStatus("");
    try {
      const state = await connections.connectBank();
      setStatus(
        state === "connected"
          ? "Bank connection confirmed."
          : "Connection was closed.",
      );
      if (state === "connected") log("Bank connection confirmed");
    } catch {
      setStatus(
        "Could not confirm a bank connection. Check Finance before trying again.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="sp-aside sp-connections">
      <p className="sp-label">Future offers</p>
      <h2>Your accounts</h2>
      <p>
        Save a card in Wallet or link an eligible bank through Plaid. You decide
        separately what a buyer may receive.
      </p>
      <div className="sp-actions">
        {(["card", "bank"] as const).map((k) => (
          <button
            key={k}
            aria-expanded={panel === k}
            onClick={() => {
              setPanel(panel === k ? null : k);
              setStatus("");
            }}
          >
            {k === "card" ? "Connect a card" : "Connect a bank"}
          </button>
        ))}
      </div>
      {panel && (
        <div className="sp-expand">
          <b>{panel === "card" ? "Private Wallet" : "Bank connection"}</b>
          <p>
            {panel === "card"
              ? "Add your existing card using the secure Wallet form. Saving a card does not verify issuer rewards."
              : "Choose your institution in Plaid. Account access and payout setup are separate."}
          </p>
          {connections ? (
            panel === "card" ? (
              <a className="sp-cta" href="/one/wallet">
                Open Wallet →
              </a>
            ) : (
              <button disabled={busy} onClick={() => void openBank()}>
                {busy ? "Opening Plaid…" : "Continue with Plaid"}
              </button>
            )
          ) : (
            <p className="sp-note">
              Open the signed-in Agent One app and unlock your vault to
              continue.
            </p>
          )}
          <p role="status">{status}</p>
        </div>
      )}
      <p className="sp-note">
        Cash for sharing requires a funded buyer request. A connection, by
        itself, pays $0.
      </p>
    </section>
  );
}
