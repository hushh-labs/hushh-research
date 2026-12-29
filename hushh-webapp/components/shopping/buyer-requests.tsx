"use client";

import { useRef, useState } from "react";
import { OneMarketplaceService } from "@/lib/one-marketplace/service";
import { OwnerTerms } from "./owner-terms";

type Choice = { id: string; scope: string; label: string; buyer: string };

export function ShoppingBuyerRequests({ token }: { token: string }) {
  const [choices, setChoices] = useState<Choice[]>();
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const pending = useRef(false);

  async function check() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(false);
    setSelected("");
    setChoices(undefined);
    try {
      const rows = await OneMarketplaceService.listRequests({
        vaultOwnerToken: token,
        role: "owner",
        status: "pending",
      });
      setChoices(
        rows.flatMap((row) => {
          const scope = row.metadata?.machine_scope;
          if (
            row.domain !== "shopping" ||
            row.status !== "pending" ||
            !row.buyerUserId ||
            !row.ownerUserId ||
            row.buyerUserId === row.ownerUserId ||
            row.metadata?.request_source !== "marketplace" ||
            typeof scope !== "string" ||
            !/^attr\.shopping\.preferences\.[a-z0-9_-]+(?:\.[a-z0-9_-]+)*(?:\.\*)?$/i.test(
              scope,
            )
          )
            return [];
          return [
            {
              id: row.id,
              scope,
              label: row.sliceName || scope,
              buyer: row.buyerLabel?.trim() || row.buyerUserId,
            },
          ];
        }),
      );
    } catch {
      setError(true);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <section
      id="buyer-requests"
      className="sp-aside"
      aria-label="Buyer requests"
    >
      <button disabled={busy} onClick={() => void check()}>
        {busy
          ? "Checking requests…"
          : "Check buyer requests for my shopping preferences"}
      </button>
      <p role="status">
        {error
          ? "Buyer requests could not be loaded. Try again."
          : choices?.length === 0
            ? "No pending requests for your shopping preferences."
            : ""}
      </p>
      {choices?.map((choice) => (
        <div key={choice.id}>
          <button
            aria-expanded={selected === choice.id}
            onClick={() => setSelected(selected === choice.id ? "" : choice.id)}
          >
            {choice.buyer} · {choice.label} · View requested terms
          </button>
          {selected === choice.id && (
            <OwnerTerms requestId={choice.id} expectedScope={choice.scope} />
          )}
        </div>
      ))}
    </section>
  );
}
