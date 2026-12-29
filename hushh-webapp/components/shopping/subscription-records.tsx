"use client";

import { useRef, useState } from "react";
import { apiJson } from "@/lib/services/api-client";

type Subscription = {
  subscription_id: string;
  consent_request_id: string;
  subscriber_id: string;
  piece_ref: string;
  scope: string;
  cadence: string;
  price_amount_cents: number;
  price_currency: string;
  term_ends_at: string;
  status: "active" | "expired" | "revoked";
};
type Report = {
  subscription: Subscription;
  flows: { event_id: number; when: string }[];
};
type StopResult = {
  subscription: Subscription;
  backing_grant: { message: string };
};
const base = "/api/one/shopping/subscriptions";

export function SubscriptionRecords({ token }: { token: string }) {
  const [report, setReport] = useState<Report[]>();
  const [confirm, setConfirm] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const options = {
    headers: { Authorization: "Bearer " + token },
    cache: "no-store" as const,
  };

  async function run(id?: string) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice("");
    setConfirm("");
    try {
      if (id) {
        const result = await apiJson<StopResult>(
          base + "/" + encodeURIComponent(id) + "/stop",
          { ...options, method: "POST" },
        );
        setReport((prev) =>
          prev?.map((row) =>
            row.subscription.subscription_id === id
              ? { ...row, subscription: result.subscription }
              : row,
          ),
        );
        setNotice("Subscription stopped. " + result.backing_grant.message);
      } else {
        const result = await apiJson<{ report: Report[] }>(base, options);
        setReport(result.report);
      }
    } catch {
      setReport(undefined);
      setNotice(
        id
          ? "Stop could not be confirmed. Check your records before trying again."
          : "Your subscription records could not be loaded.",
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="sp-aside" aria-label="My shopping subscriptions">
      <h2>My shopping subscriptions</h2>
      <button disabled={busy} onClick={() => void run()}>
        {busy
          ? "Checking…"
          : report
            ? "Refresh records"
            : "View my subscriptions"}
      </button>
      <p role="status">
        {notice ||
          (report?.length === 0
            ? "No shopping subscriptions on this account."
            : "")}
      </p>
      {report?.map(({ subscription: s, flows }) => (
        <details key={s.subscription_id}>
          <summary>
            {s.subscriber_id} · {s.status}
          </summary>
          <p>
            {s.piece_ref} · {s.scope}
          </p>
          <p>
            Agreed price: {s.price_currency}{" "}
            {(s.price_amount_cents / 100).toFixed(2)} · {s.cadence}. Term ends{" "}
            {new Date(s.term_ends_at).toLocaleString()}.
          </p>
          <p>
            {flows.length} authorized access{" "}
            {flows.length === 1 ? "event" : "events"}. Earnings require a
            separate settlement record.
          </p>
          {flows.length > 0 && (
            <details>
              <summary>Access history</summary>
              <ul>
                {flows.map((f) => (
                  <li key={f.event_id}>{new Date(f.when).toLocaleString()}</li>
                ))}
              </ul>
            </details>
          )}
          <a
            href={
              "/one/consent?requestId=" +
              encodeURIComponent(s.consent_request_id)
            }
          >
            Review original consent
          </a>
          {s.status === "active" &&
            (confirm === s.subscription_id ? (
              <div>
                <p>
                  Stop future access through this subscription? You can review
                  the underlying consent separately.
                </p>
                <button
                  disabled={busy}
                  onClick={() => void run(s.subscription_id)}
                >
                  Confirm stop
                </button>
                <button onClick={() => setConfirm("")}>
                  Keep subscription
                </button>
              </div>
            ) : (
              <button
                disabled={busy}
                onClick={() => setConfirm(s.subscription_id)}
              >
                Stop subscription
              </button>
            ))}
        </details>
      ))}
    </section>
  );
}
