"use client";
import { useState } from "react";

const fieldLabels = {
  name: "Name",
  email: "Contact email",
  address: "Mailing address",
  institution: "Bank name and account type",
  transaction: "One selected transaction: merchant, date and amount",
  interest: "Card I’m interested in",
} as const;
export type SharingPlan = { fields: string[]; askingCents: number };
export function SharingPlanEditor({
  initial,
  save,
  log,
  online,
}: {
  initial?: SharingPlan;
  save?: (plan: SharingPlan) => Promise<void>;
  log: (s: string) => void;
  online: boolean;
}) {
  const [fields, setFields] = useState<string[]>(initial?.fields ?? []);
  const [amount, setAmount] = useState(
    String((initial?.askingCents ?? 5000) / 100),
  );
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const cents = Math.round(Number(amount) * 100);
  const valid = /^\d{1,5}(\.\d{1,2})?$/.test(amount) && cents > 0;
  async function remember() {
    if (!valid || !fields.length || busy) return;
    setBusy(true);
    setStatus("");
    try {
      if (save) await save({ fields, askingCents: cents });
      setStatus(
        online
          ? "Asking price and selected field names saved privately."
          : "Draft recorded for this preview session.",
      );
      log(
        "Prepared private sharing terms · " +
          new Intl.NumberFormat("en-US", {
            style: "currency",
            currency: "USD",
          }).format(cents / 100),
      );
    } catch {
      setStatus("Could not save these terms. Nothing was published.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="sp-aside sp-plan">
      <p className="sp-label">Information marketplace</p>
      <h2>One-time sharing terms</h2>
      <p>
        Choose the details you would consider sharing once with a buyer. Bank
        connection alone earns no cash.
      </p>
      <p className="sp-ask">
        {valid
          ? new Intl.NumberFormat("en-US", {
              style: "currency",
              currency: "USD",
            }).format(cents / 100)
          : "—"}{" "}
        <small>asking price · unpaid</small>
      </p>
      <details>
        <summary>Choose details and asking price</summary>
        <fieldset disabled={busy}>
          <legend>Information I would consider sharing</legend>
          {Object.entries(fieldLabels).map(([key, label]) => (
            <label key={key}>
              <input
                type="checkbox"
                checked={fields.includes(key)}
                onChange={(e) => {
                  setStatus("");
                  setFields((old) =>
                    e.target.checked
                      ? [...old, key]
                      : old.filter((k) => k !== key),
                  );
                }}
              />
              {label}
            </label>
          ))}
        </fieldset>
        <label>
          My asking price (USD)
          <input
            type="number"
            value={amount}
            min=".01"
            max="99999.99"
            step=".01"
            onChange={(e) => {
              setAmount(e.target.value);
              setStatus("");
            }}
          />
        </label>
        <p className="sp-note">
          This draft contains field names only. Review the exact values, buyer,
          purpose, access period and payment terms in Guardian before sharing.
        </p>
        <button
          disabled={
            busy || !valid || !fields.length || Boolean(online && !save)
          }
          onClick={() => void remember()}
        >
          {busy ? "Saving…" : "Save private terms"}
        </button>
        {online && (
          <a href="/one/marketplace">Manage listings and buyer requests →</a>
        )}
        <p role="status">{status}</p>
      </details>
    </section>
  );
}
