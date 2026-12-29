"use client";

import { useState } from "react";

export function SubscriptionProposal({
  expanded,
  signedIn = false,
}: { expanded?: boolean; signedIn?: boolean } = {}) {
  const [buyer, setBuyer] = useState("");
  const [preference, setPreference] = useState("");
  const [price, setPrice] = useState("");
  const [review, setReview] = useState(false);
  const validPrice = /^\d{1,5}(\.\d{1,2})?$/.test(price) && Number(price) > 0;
  const monthly = validPrice
    ? Number(price).toLocaleString("en-US", {
        style: "currency",
        currency: "USD",
      })
    : "";
  return (
    <section
      className="sp-aside sp-plan"
      aria-label="Agent One information subscription"
    >
      <p className="sp-label">Agent One subscriptions</p>
      <h2>Put a price on one preference</h2>
      <p>
        A buyer could subscribe to one shopping preference you choose to update.
        You set the monthly asking price.
      </p>
      <details open={expanded}>
        <summary>Explore monthly terms</summary>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            setReview(true);
          }}
        >
          <label>
            Preference to offer
            <input
              value={preference}
              maxLength={160}
              required
              placeholder="For example, I prefer repairable headphones"
              onChange={(e) => {
                setPreference(e.target.value);
                setReview(false);
              }}
            />
          </label>
          <label>
            Buyer you would consider
            <input
              value={buyer}
              maxLength={100}
              required
              placeholder="Buyer or organization"
              onChange={(e) => {
                setBuyer(e.target.value);
                setReview(false);
              }}
            />
          </label>
          <label>
            Monthly asking price (USD)
            <input
              inputMode="decimal"
              value={price}
              placeholder="Enter an amount"
              maxLength={8}
              required
              onChange={(e) => {
                setPrice(e.target.value);
                setReview(false);
              }}
            />
          </label>
          <button
            type="submit"
            disabled={!preference.trim() || !buyer.trim() || !validPrice}
          >
            Preview my terms
          </button>
        </form>
        <div aria-live="polite">
          {review && (
            <div className="sp-expand">
              <b>Private proposal · {monthly} per month</b>
              <dl>
                <dt>Preference</dt>
                <dd>{preference.trim()}</dd>
                <dt>Proposed buyer</dt>
                <dd>{buyer.trim()}</dd>
                <dt>Allowed use</dt>
                <dd>Recommend offers matching this preference</dd>
                <dt>Access term</dt>
                <dd>One month, with owner approval for renewal</dd>
              </dl>
              <p>
                No buyer has received these terms. Earnings begin only after a
                real agreement settles.
              </p>
              {signedIn && (
                <a href="/one/marketplace">
                  Open Marketplace to review real requests →
                </a>
              )}
            </div>
          )}
        </div>
        <p className="sp-note">
          These inputs stay on this screen and clear when you leave. Your
          conversation, identity and bank activity are outside this proposal.
        </p>
      </details>
    </section>
  );
}
